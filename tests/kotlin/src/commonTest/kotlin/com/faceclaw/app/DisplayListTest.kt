package com.faceclaw.app

import kotlin.test.*
import kotlin.random.Random

class DisplayListTest {
    private fun hex(s: String) = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    @Test fun screenCopyPreservesOffsetsClippingPaddingAndAliasing() {
        val random = Random(42)
        val renderer = DisplayListRenderer(emptyMap())
        for (sourceWidth in listOf(1, 2, 3, 7, 8, 640)) for (destinationWidth in listOf(1, 2, 3, 7, 8, 640)) {
            for (shared in listOf(false, true)) for (shift in listOf(-3, 0, 2)) {
                val sourceHeight = random.nextInt(1, 5); val destinationHeight = random.nextInt(1, 5)
                val sourceOffset = random.nextInt(4); val destinationOffset = random.nextInt(4)
                val size = maxOf(sourceOffset + (sourceWidth + 1) / 2 * sourceHeight,
                    destinationOffset + (destinationWidth + 1) / 2 * destinationHeight) + 3
                val source = random.nextBytes(size)
                val destination = if (shared) source else random.nextBytes(size)
                val expectedSource = source.copyOf()
                val expectedDestination = if (shared) expectedSource else destination.copyOf()
                // Original per-pixel semantics, including cascading writes when
                // views alias and ignoring shiftX when reading the source.
                val referenceSource = DisplayListRenderer.Target(expectedSource, sourceWidth, sourceHeight, sourceOffset, 5)
                val referenceDestination = DisplayListRenderer.Target(expectedDestination, destinationWidth, destinationHeight, destinationOffset, shift)
                for (y in 0 until sourceHeight) for (x in 0 until sourceWidth)
                    referenceDestination.put(x, y, referenceSource.get(x, y))
                assertEquals(emptySet(), renderer.render(DrawProtocol.SCREEN,
                    DisplayListRenderer.Target(source, sourceWidth, sourceHeight, sourceOffset, 5),
                    DisplayListRenderer.Target(destination, destinationWidth, destinationHeight, destinationOffset, shift)))
                assertContentEquals(expectedDestination, destination, "$sourceWidth/$destinationWidth shared=$shared shift=$shift")
                assertContentEquals(expectedSource, source)
            }
        }
        val source = random.nextBytes(640 * 480 / 2)
        val destination = ByteArray(source.size)
        renderer.render(DrawProtocol.SCREEN, DisplayListRenderer.Target(source,640,480), DisplayListRenderer.Target(destination,640,480))
        assertContentEquals(source, destination)
    }
    @Test fun rectCopyMatchesPerPixelReferenceWithShiftsClipsAndAliasing() {
        val random = Random(7)
        repeat(4000) { case ->
            val width = random.nextInt(1, 20); val height = random.nextInt(1, 6)
            val offset = random.nextInt(3); val shift = random.nextInt(-4, 5)
            val clip = if (random.nextBoolean()) null else {
                val left = random.nextInt(-3, width + 1); val top = random.nextInt(-2, height + 1)
                intArrayOf(left, top, left + random.nextInt(0, width + 3), top + random.nextInt(0, height + 2))
            }
            // Screen as a separate array, the target's own array at another offset, or the target itself.
            val mode = random.nextInt(3)
            val screenWidth = random.nextInt(1, 20); val screenHeight = random.nextInt(1, 6)
            val screenOffset = random.nextInt(3)
            val targetSize = offset + (width + 1) / 2 * height
            val screenSize = screenOffset + (screenWidth + 1) / 2 * screenHeight
            val bytes = random.nextBytes(maxOf(targetSize, if (mode == 1) screenSize else 0) + 2)
            val screenBytes = if (mode == 0) random.nextBytes(screenSize + 1) else bytes
            val sourceId = if (mode == 2) DrawProtocol.CURRENT else DrawProtocol.SCREEN
            val sourceWidth = if (mode == 2) width else screenWidth
            val sourceHeight = if (mode == 2) height else screenHeight
            val w = random.nextInt(1, sourceWidth + 1); val h = random.nextInt(1, sourceHeight + 1)
            val x = random.nextInt(sourceWidth - w + 1); val y = random.nextInt(sourceHeight - h + 1)
            val dx = random.nextInt(-w - 5, width + 5); val dy = random.nextInt(-h - 2, height + 2)

            val expected = bytes.copyOf()
            val expectedScreen = if (mode == 0) screenBytes.copyOf() else expected
            val referenceTarget = DisplayListRenderer.Target(expected, width, height, offset, shift, clip)
            val referenceSource = if (mode == 2) referenceTarget
                else DisplayListRenderer.Target(expectedScreen, screenWidth, screenHeight, screenOffset)
            val snapshot = IntArray(w * h) { referenceSource.get(x + it % w, y + it / w) }
            for (i in snapshot.indices) referenceTarget.put(dx + i % w, dy + i / w, snapshot[i])

            val target = DisplayListRenderer.Target(bytes, width, height, offset, shift, clip)
            val screen = if (mode == 2) target else DisplayListRenderer.Target(screenBytes, screenWidth, screenHeight, screenOffset)
            DisplayListRenderer(emptyMap()).execute(
                DrawProtocol.sequence(listOf(DrawProtocol.rectCopy(sourceId, x, y, w, h, dx, dy))), target, screen)
            assertContentEquals(expected, bytes, "case $case")
            if (mode == 0) assertContentEquals(expectedScreen, screenBytes, "case $case screen")
        }
    }
    @Test fun invalidGraphDoesNotCopyScreenIntoComposition() {
        val screen = hex("12345678"); val composition = hex("9abcdef0")
        val resources = mapOf(1 to DrawProtocol.displayList(listOf(byteArrayOf(99,0))))
        assertFails { DisplayListRenderer(resources).render(1, DisplayListRenderer.Target(screen,8,1), DisplayListRenderer.Target(composition,8,1)) }
        assertContentEquals(hex("9abcdef0"), composition)
    }
    @Test fun oddPixelsRawRleClippingFontsNestedListsAndLut() {
        val raw = DrawProtocol.rawImage(3, 3, hex("123045607890"))
        val font = ByteArray(197); font[0]=1; font[67]=193.toByte(); hex("0801011f").copyInto(font,193)
        val resources = mutableMapOf(10 to raw, 11 to hex("0802024f"), 12 to font)
        val nested = listOf(DrawProtocol.image(11, -1, 0), DrawProtocol.bbox(hex("0c000000"), 2, 1, 0, 1, 1, 10))
        resources[20]=DrawProtocol.displayList(nested)
        val calls = listOf(DrawProtocol.call(DRAW_OP_DISPLAY_LIST,DrawProtocol.word(20)), DrawProtocol.image(10,3,1),
            DrawProtocol.call(DRAW_OP_TEXT,hex("0c0007030f0141")), DrawProtocol.lut(8,4,128))
        resources[21]=DrawProtocol.displayList(calls)
        // Like the C harness, seed composition with the screen: this list has no screen copy.
        val screen=hex("123456789abcdef0123456789abcdef0"); val output=screen.copyOf()
        val renderer=DisplayListRenderer(resources)
        assertEquals(setOf(10,11,12,20,21),renderer.render(21,DisplayListRenderer.Target(screen,8,4),DisplayListRenderer.Target(output,8,4)))
        // Shared with the C sanitizer harness: signed clipping, resource target override, font and LUT.
        assertContentEquals(hex("81223344755162701122334445544578"),output)
        val first=output.copyOf(); screen.copyInto(output); renderer.render(21,DisplayListRenderer.Target(screen,8,4),DisplayListRenderer.Target(output,8,4))
        assertContentEquals(first,output)
        assertContentEquals(hex("123456789abcdef0123456789abcdef0"),screen)
    }
    @Test fun rootListsComposeTheScreenCopyAndClearBeforeDepthShifts() {
        val screen = ByteArray(640 * 480 / 2) { (0x12 + it * 0x22).toByte() }
        val sourceTarget = DisplayListRenderer.Target(screen, 640, 480)
        // Without a copy, a root presents only what it draws.
        val empty = mapOf(1 to DrawProtocol.displayList(emptyList()))
        val composition = ByteArray(screen.size) { 0x55 }
        DisplayListRenderer(empty).render(1, sourceTarget, DisplayListRenderer.Target(composition, 640, 480))
        assertTrue(composition.all { it == 0x55.toByte() })
        for (depth in listOf(-64, -17, 0, 1, 32)) for (right in listOf(false, true)) {
            val resources = mapOf(1 to DrawProtocol.displayList(DrawProtocol.screenCopy(640, 480, depth)))
            val output = ByteArray(screen.size) { -1 }
            val target = DisplayListRenderer.Target(output, 640, 480)
            DisplayListRenderer(resources, rightLens = right).render(1, sourceTarget, target)
            val shift = DrawProtocol.depthOffset(depth, right)
            for (y in listOf(0, 479)) for (x in 0 until 640) {
                val sx = x - shift
                assertEquals(if (sx in 0 until 640) sourceTarget.get(sx, y) else 0, target.get(x, y), "depth=$depth right=$right x=$x")
            }
        }
        // Clear fills the whole resource target, padding included, and ignores depth.
        val raw = DrawProtocol.rawImage(3, 2, hex("1234ab12"))
        DisplayListRenderer(mapOf(5 to raw)).execute(DrawProtocol.sequence(listOf(DrawProtocol.clear(7, target = 5))),
            DisplayListRenderer.Target(ByteArray(1), 1, 1))
        assertContentEquals(DrawProtocol.rawImage(3, 2, hex("77777777")), raw)
        val rejected = DrawProtocol.call(DRAW_OP_CLEAR, hex("10"))
        assertFails { DisplayListRenderer(emptyMap()).execute(DrawProtocol.sequence(listOf(rejected)), DisplayListRenderer.Target(ByteArray(1), 1, 1)) }
    }
    @Test fun graphValidationPrecedesMutationAndCopyPreservesOverlap() {
        val screen=hex("12345678"); val target=DisplayListRenderer.Target(screen,8,1)
        val copy=DrawProtocol.call(DRAW_OP_RECT_COPY,hex("feff0000060001000200"))
        DisplayListRenderer(emptyMap()).execute(DrawProtocol.sequence(listOf(copy)),target)
        assertContentEquals(hex("12123456"),screen)
        // Revision 29: an animated source row scrolls a raw strip; source bounds are checked each frame.
        val strip=mapOf(9 to DrawProtocol.rawImage(2,4,hex("11223344")))
        val scroll=DrawProtocol.rectCopy(9,DrawValue.Integer(0),DrawValue.animate(0,2,100),2,2,DrawValue.Integer(0),DrawValue.Integer(0))
        for ((elapsed,rows) in listOf(0L to "1122",100L to "3344",500L to "3344")) {
            val window=DisplayListRenderer.Target(ByteArray(2),2,2)
            val renderer=DisplayListRenderer(strip)
            renderer.execute(DrawProtocol.sequence(listOf(scroll)),window,elapsedMs=elapsed)
            assertContentEquals(hex(rows),window.bytes); assertEquals(elapsed<100,renderer.animationPending)
        }
        val past=DrawProtocol.rectCopy(9,0,3,2,2,0,0)
        assertFails { DisplayListRenderer(strip).execute(DrawProtocol.sequence(listOf(past)),DisplayListRenderer.Target(ByteArray(2),2,2)) }
        val valid=DrawProtocol.bbox(hex("ffffffff"),4,0,0,8,1)
        assertFails { DisplayListRenderer(emptyMap()).execute(DrawProtocol.sequence(listOf(valid,byteArrayOf(99,0))),target) }
        assertContentEquals(hex("12123456"),screen)
        val cyclic=mapOf(1 to DrawProtocol.displayList(listOf(DrawProtocol.call(DRAW_OP_DISPLAY_LIST,DrawProtocol.word(2)))),
            2 to DrawProtocol.displayList(listOf(DrawProtocol.call(DRAW_OP_DISPLAY_LIST,DrawProtocol.word(1)))))
        assertFails { DisplayListRenderer(cyclic).render(1,target,target) }
    }
    @Test fun roundedRectsAndNestedOddNegativeDepthMatchFirmwareOnBothLenses() {
        val resources = mapOf(
            40 to hex("0404000200f00f0ff0"),
            41 to hex("0202000d0008020201010c0008000300040a0800040202280005041f"),
            42 to hex("02010005000702fd2900"))
        val screen = hex("012345601234560112345601234560122345601234560123345601234560123445601234560123455601234f60123456601234560123456001234560123456011234560123456012234560123456012334560123456012344560123456012345")
        val expected = listOf("01234560123456011aaaaaaaaaa56012aa45644444aa0123a4564444456a1234a564f44f564a2345a6444fff644a3456a4444456444a4560aa44456444aa56011aaaaaaaaaa56012234560123456012334560123456012344560123456012345", "012345601234560112aaaaaaaaaa60122aa56444445aa1233a5644444564a2344a644f44f644a3455a4444ff6444a4566a4444564444a5600aa44564444aa60112aaaaaaaaaa6012234560123456012334560123456012344560123456012345")
        for (right in listOf(false, true)) {
            val output = screen.copyOf() // the shared vector's list has no screen copy
            DisplayListRenderer(resources, rightLens = right).render(42, DisplayListRenderer.Target(screen,16,12), DisplayListRenderer.Target(output,16,12))
            assertContentEquals(hex(expected[if(right) 1 else 0]), output)
        }
        for (depth in -128..127) {
            assertEquals(kotlin.math.floor(depth / 2.0).toInt(), DrawProtocol.depthOffset(depth, false))
            assertEquals(-kotlin.math.floor((depth + 1) / 2.0).toInt(), DrawProtocol.depthOffset(depth, true))
        }
    }
    @Test fun roundedFillPreservesBrighterTextAndDepthClipsWithoutNibbleDamage() {
        val pixels = ByteArray(32) { 0x11 }; pixels[13] = 0xf1.toByte()
        val target = DisplayListRenderer.Target(pixels,8,8)
        val fill = DrawProtocol.roundedRect(-1,0,8,8,2,6,16,2)
        DisplayListRenderer(emptyMap()).execute(DrawProtocol.sequence(listOf(fill)),target)
        assertEquals(15,target.get(2,3)); assertEquals(6,target.get(3,3)); assertEquals(1,target.get(0,0))
        val bbox = DrawProtocol.call(DRAW_OP_BOUNDING_BOX,hex("00000002010f10"),depth=-1)
        DisplayListRenderer(emptyMap()).execute(DrawProtocol.sequence(listOf(bbox)),target)
        assertEquals(15,target.get(0,0));assertEquals(1,target.get(7,0))
        val before=pixels.copyOf()
        assertFails { DisplayListRenderer(emptyMap()).execute(DrawProtocol.sequence(listOf(byteArrayOf(8,2))),target) }
        assertContentEquals(before,pixels)
    }
    @Test fun depthImagesStayOutOfScreenAndReplayAtDepthTwo() {
        val planner=ScenePlanner(ResourceCacheState()); val left=Glasses(); val right=Glasses(true)
        val app=ByteArray(640*480/2) { 0x11 }
        fun row(x:Int) = DepthImage(x,8,8,4,2,hex("00ff0000000000000000000000000000"))
        val scene=ShellScene(emptyList(),listOf(row(10)))
        val first=planner.plan(app,640,480,null,scene,1);left.apply(first.commands);right.apply(first.commands)
        assertContentEquals(app,left.screen);assertContentEquals(app,right.screen)
        val l=DisplayListRenderer.Target(left.composition,640,480);val r=DisplayListRenderer.Target(right.composition,640,480)
        assertEquals(15,l.get(13,8));assertEquals(15,r.get(11,8));assertEquals(1,l.get(9,8))
        val moved=planner.plan(app,640,480,null,ShellScene(emptyList(),listOf(row(20))),1)
        assertFalse(moved.commands.any { it[0].toInt()==26 || it[0].toInt()==29 })
        left.apply(moved.commands);assertContentEquals(app,left.screen)
        left.apply(planner.plan(app,640,480,null,ShellScene.EMPTY,1).commands)
        assertContentEquals(app,left.composition)
    }
    @Test fun contextMenusAndSidebarDepthReplayOnBothLensesWithoutBakedCopies() {
        fun record(kind: Int, x: Int, y: Int, w: Int, h: Int, depth: Int, gray: ByteArray): DepthImage {
            val bytes = DrawProtocol.word(x) + DrawProtocol.word(y) + DrawProtocol.word(w) + DrawProtocol.word(h) +
                byteArrayOf(depth.toByte()) + DrawProtocol.word(0) + gray
            return DepthImage.read(ArrayByteReader(bytes), kind)
        }
        val menu = record(5, 10, 10, 8, 8, 4, ByteArray(64) { if (it == 0) 0 else 1 })
        val selected = record(4, 12, 12, 4, 2, 6, ByteArray(8) { -1 })
        val icon = record(4, 30, 10, 2, 2, -2, ByteArray(4) { -1 })
        val app = ByteArray(640 * 480 / 2) { 0x66 }
        val planner = ScenePlanner(ResourceCacheState())
        val scene = ShellScene(emptyList(), listOf(menu, selected, icon))
        val plan = planner.plan(app, 640, 480, null, scene, 1)
        for (right in listOf(false, true)) {
            val glasses = Glasses(right); glasses.apply(plan.commands)
            assertContentEquals(app, glasses.screen)
            val output = DisplayListRenderer.Target(glasses.composition,640,480)
            val shift = if (right) -2 else 2
            assertEquals(6, output.get(10 + shift,10)) // transparent corner
            assertEquals(0, output.get(11 + shift,10)) // opaque black stays opaque
            assertEquals(15, output.get(12 + (if (right) -3 else 3),12))
            assertEquals(15, output.get(30 + (if (right) 1 else -1),10))
            assertEquals(6, output.get(if (right) 30 else 31,10)) // no unshifted icon
            val preview = scene.preview(ByteArray(640*480) { 96 },640,480,right)
            assertContentEquals(glasses.composition, BmpUtil.pack4bppFromGray8(preview,640,480))
        }
        // The shell uses an independently owned surface with its own depth.
        val shell = ShellScene(listOf(ShellScene.Layer(1,10,10,8,8,256,ByteArray(32),listOf(selected),4)))
        val left = shell.preview(ByteArray(640*480) { 96 },640,480)
        val right = shell.preview(ByteArray(640*480) { 96 },640,480,true)
        assertEquals(0,left[10*640+12].toInt()); assertEquals(96,left[10*640+10].toInt())
        assertEquals(0,right[10*640+8].toInt()); assertEquals(96,right[10*640+16].toInt())
    }
    /**
     * A window's floating menu dims the window under it as the glasses draw (a DIM_UNDERNEATH record ahead of its
     * depth image), so the screen keeps the window's pixels as painted and nothing is sent again dimmed.
     */
    @Test fun aWindowMenuDimsWhatIsUnderItWithoutChangingTheScreenOrDimmingTheShell() {
        val quarter = 64
        val c = SurfaceCompositor()
        c.configureScreen(640, 480)
        c.configureSurface("app", 32, 40, 576, 260, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        // The frame's drawings: dim to a quarter, then an opaque 8x4 menu at (100, 20) in the window, depth 0.
        val menu = byteArrayOf(DrawRecordKind.MASKED_IMAGE.toByte()) + DrawProtocol.word(100) + DrawProtocol.word(20) +
            DrawProtocol.word(8) + DrawProtocol.word(4) + byteArrayOf(0) + DrawProtocol.word(0) + ByteArray(32) { -1 }
        val draws = byteArrayOf(DrawRecordKind.DIM_UNDERNEATH.toByte()) + DrawProtocol.word(quarter) + menu
        c.submitSurface("app", ArrayByteReader(ByteArray(576 * 260) { 0xC0.toByte() }), 0, 0, 576, 260, "window", ArrayByteReader(draws))
        // One white 2x1 shell layer (the chrome) at (10, 10), which dims nothing.
        val header = listOf(1, 1, 10, 10, 2, 1, 256, 0, 0).flatMap { listOf(it.toByte(), (it shr 8).toByte()) }.toByteArray()
        c.setShellScene(ArrayByteReader(header + byteArrayOf(-1, -1) + DrawProtocol.word(0)))
        val composite = c.composite()
        val scene = composite.shellScene
        assertEquals(listOf(quarter, RetainedDrawing.DIM_NONE), scene.selections.map { it.dimUnderneath })
        assertTrue(scene.selections[0].resources.isEmpty())
        // The dim covers the whole target and comes ahead of the menu's own calls and the shell's layer.
        val calls = scene.calls(640, 480, intArrayOf(1), intArrayOf(2))
        val lut = calls.indexOfFirst { it.contentEquals(DrawProtocol.lut(640, 480, quarter)) }
        assertEquals(1, lut) // right after the screen copy
        assertEquals(1, calls.count { it.contentEquals(DrawProtocol.lut(640, 480, quarter)) })
        // Its fingerprint tells a dimmed frame from an undimmed one.
        c.submitSurface("app", ArrayByteReader(ByteArray(576 * 260) { 0xC0.toByte() }), 0, 0, 576, 260, "window", ArrayByteReader(menu))
        assertFalse(c.composite().shellScene.fingerprint == scene.fingerprint)

        val screen = BmpUtil.pack4bppFromGray8(composite.screenGray, 640, 480)
        val glasses = Glasses()
        glasses.apply(ScenePlanner(ResourceCacheState()).plan(screen, 640, 480, null, scene, 1).commands)
        // The screen holds the window as it painted it (level 12).
        assertContentEquals(screen, glasses.screen)
        assertEquals(12, DisplayListRenderer.Target(glasses.screen, 640, 480).get(300, 200))
        val output = DisplayListRenderer.Target(glasses.composition, 640, 480)
        // What is shown: the window at a quarter of its light, the menu and the shell's layer at full.
        assertEquals(3, output.get(300, 200))
        assertEquals(15, output.get(32 + 100, 40 + 20))
        assertEquals(15, output.get(32 + 107, 40 + 23))
        assertEquals(15, output.get(10, 10))
        // The phone's mirror shows the same.
        val preview = scene.preview(composite.screenGray, 640, 480)
        assertContentEquals(glasses.composition, BmpUtil.pack4bppFromGray8(preview, 640, 480))
    }

    private class Glasses(val right: Boolean = false) {
        val resources=mutableMapOf<Int,ByteArray>(); val screen=ByteArray(640*480/2);val composition=ByteArray(screen.size)
        var root=65535
        fun apply(commands: List<ByteArray>) {
            for(b in commands) when(b[0].toInt()) {
                21 -> { var p=3;repeat(DrawProtocol.u16(b,1)) {
                    val id=DrawProtocol.u16(b,p); val total=DrawProtocol.u16(b,p+2) or (DrawProtocol.u16(b,p+4) shl 16)
                    val offset=DrawProtocol.u16(b,p+6);val n=DrawProtocol.u16(b,p+8)
                    b.copyInto(resources.getOrPut(id){ByteArray(total)},offset,p+10,p+10+n);p+=10+n
                } }
                22 -> repeat(DrawProtocol.u16(b,1)) { resources.remove(DrawProtocol.u16(b,3+it*2)) }
                29 -> repeat(DrawProtocol.u16(b,1)) { val p=3+it*6;resources.getOrPut(DrawProtocol.u16(b,p)) { DrawProtocol.rawImage(DrawProtocol.u16(b,p+2),DrawProtocol.u16(b,p+4)) } }
                26 -> DisplayListRenderer(resources, rightLens = right).execute(b.copyOfRange(1,b.size),DisplayListRenderer.Target(screen,640,480))
                27 -> root=DrawProtocol.u16(b,1)
                28 -> DisplayListRenderer(resources, rightLens = right).render(root,DisplayListRenderer.Target(screen,640,480),DisplayListRenderer.Target(composition,640,480))
                else -> error("legacy command ${b[0]}")
            }
        }
    }
    @Test fun persistentShellUpdatesDoNotPolluteScreenAndClosingRevealsCurrentApp() {
        val cache=ResourceCacheState();val planner=ScenePlanner(cache);val glasses=Glasses()
        val app=ByteArray(640*480/2){0x99.toByte()}
        val overlay=ShellScene(listOf(ShellScene.Layer(1,0,0,3,3,128,hex("fff0fff0fff0"))))
        val first=planner.plan(app,640,480,null,overlay,1);glasses.apply(first.commands)
        assertContentEquals(app,glasses.screen);assertEquals(255,glasses.composition[0].toInt() and 255)
        // Half of level 9 is a 5/4 checkerboard; x=200 on row 0 is an even pixel.
        assertEquals(0x54,glasses.composition[100].toInt() and 255)
        val changed=ShellScene(listOf(ShellScene.Layer(1,0,0,3,3,128,hex("111011101110"))))
        val repaint=planner.plan(app,640,480,null,changed,1)
        assertFalse(repaint.commands.any { it[0].toInt() in listOf(21,22,29) })
        glasses.apply(repaint.commands);assertContentEquals(app,glasses.screen)
        val newer=app.copyOf();newer[0]=0x22
        glasses.apply(planner.plan(newer,640,480,null,changed,1).commands)
        glasses.apply(planner.plan(newer,640,480,null,ShellScene.EMPTY,1).commands)
        assertContentEquals(newer,glasses.composition)
        cache.reset();val reconnect=planner.plan(newer,640,480,null,changed,1)
        assertTrue(reconnect.commands.any { it[0].toInt()==29 });glasses.apply(reconnect.commands)
        assertContentEquals(newer,glasses.screen)
    }
    @Test fun aSurfaceTheSceneLeavesOutIsRememberedWhileItStaysCached() {
        val cache=ResourceCacheState();val planner=ScenePlanner(cache);val glasses=Glasses()
        val app=ByteArray(640*480/2){0x99.toByte()}
        val bar=ShellScene.Layer(1,40,8,8,4,256,hex("f1f1f1f1"+"12345678"+"0f0f0f0f"+"ffffffff"))
        val shown=ShellScene(listOf(bar))
        fun draws(plan: ScenePlanner.Plan) = plan.commands.filter { it[0].toInt()==26 }
        fun surfaceDraws(plan: ScenePlanner.Plan) = draws(plan).sumOf { message ->
            // [26][count16]{[length16][op][flags]...}: calls whose flags name a resource target.
            var p=3;var n=0
            repeat(DrawProtocol.u16(message,1)) { val length=DrawProtocol.u16(message,p);if(message[p+3].toInt() and DRAW_FLAG_RESOURCE_TARGET!=0) n++;p+=2+length }
            n
        }
        val first=planner.plan(app,640,480,null,shown,1);glasses.apply(first.commands)
        assertEquals(1,surfaceDraws(first))
        val composed=glasses.composition.copyOf()
        // Blanked: the scene has no layers and the screen goes black.
        val black=ByteArray(app.size)
        glasses.apply(planner.plan(black,640,480,null,ShellScene.EMPTY,1).commands)
        assertContentEquals(black,glasses.composition)
        // Back as it was: the surface is in the root list again and nothing is drawn into it.
        val back=planner.plan(app,640,480,null,shown,1)
        assertEquals(0,surfaceDraws(back));assertFalse(back.commands.any { it[0].toInt()==29 })
        glasses.apply(back.commands);assertContentEquals(composed,glasses.composition)
        // Back changed after another absence: only the changed pixels' box, not the whole surface.
        glasses.apply(planner.plan(black,640,480,null,ShellScene.EMPTY,1).commands)
        val changed=ShellScene(listOf(ShellScene.Layer(1,40,8,8,4,256,hex("f1f1f1f1"+"12345678"+"0f0f0f0f"+"fffffff0"))))
        val delta=planner.plan(app,640,480,null,changed,1)
        assertEquals(1,surfaceDraws(delta))
        assertTrue(delta.commands.sumOf { it.size } < first.commands.sumOf { it.size })
        glasses.apply(delta.commands)
        val expected=Glasses();expected.apply(ScenePlanner(ResourceCacheState()).plan(app,640,480,null,changed,1).commands)
        assertContentEquals(expected.composition,glasses.composition)
        // Once the glasses' cache is in doubt, what the surface held is forgotten with it.
        glasses.apply(planner.plan(black,640,480,null,ShellScene.EMPTY,1).commands)
        cache.reset()
        val reconnect=planner.plan(app,640,480,null,changed,1)
        assertTrue(reconnect.commands.any { it[0].toInt()==29 });assertEquals(1,surfaceDraws(reconnect))
        val fresh=Glasses();fresh.apply(reconnect.commands);assertContentEquals(expected.composition,fresh.composition)
    }
    @Test fun aFrameDrawsItsSurfacesAndScreenInOneMessageAfterItsUploads() {
        val cache=ResourceCacheState();val planner=ScenePlanner(cache);val glasses=Glasses()
        val app=ByteArray(640*480/2){0x44};app[0]=0x12;app[app.size-1]=0x21
        val scene=ShellScene(listOf(
            ShellScene.Layer(1,0,0,8,2,256,hex("ffffffff11111111")),
            ShellScene.Layer(2,100,40,4,2,256,hex("12345678"),depth=4)))
        val plan=planner.plan(app,640,480,null,scene,1)
        val kinds=plan.commands.map { it[0].toInt() }
        assertEquals(1,kinds.count { it==26 },"$kinds")
        // Creations and uploads the draws need come first; then the list, the root and the present.
        assertTrue(kinds.indexOf(26) > kinds.indexOfLast { it==29 })
        assertEquals(listOf(21,27,28),kinds.drop(kinds.indexOf(26)+1))
        assertTrue(plan.timing.contains("surfaces=") && plan.timing.contains("screen=") && plan.timing.contains("commands=${plan.commands.size} "),plan.timing)
        glasses.apply(plan.commands);assertContentEquals(app,glasses.screen)
        val reference=Glasses();reference.screen.let { app.copyInto(it) }
        val output=DisplayListRenderer.Target(glasses.composition,640,480)
        assertEquals(15,output.get(0,0));assertEquals(1,output.get(0,1));assertEquals(1,output.get(102,40));assertEquals(2,output.get(103,40))
        // A later frame that changes one surface and the screen still sends one draw message.
        val next=app.copyOf();next[320*100]=0x77
        val moved=ShellScene(listOf(scene.layers[0],ShellScene.Layer(2,100,40,4,2,256,hex("12345670"),depth=4)))
        val second=planner.plan(next,640,480,null,moved,1)
        assertEquals(1,second.commands.count { it[0].toInt()==26 })
        glasses.apply(second.commands);assertContentEquals(next,glasses.screen)
    }
    @Test fun preloadingChangesNothingOnTheGlassesAndLeavesNothingToUpload() {
        // With room to spare, and with a cache so full that every new picture evicts an old one.
        for (full in listOf(false, true)) {
            val cache = ResourceCacheState(); val planner = ScenePlanner(cache); val glasses = Glasses()
            fun frame(name: String, seed: Int): Pair<ByteArray, Array<SurfaceCompositor.ScreenDraw>?> {
                val side = 200
                val noise = kotlin.random.Random(seed)
                val art = ByteArray(side * side) { (17 * noise.nextInt(1, 16)).toByte() }
                val c = SurfaceCompositor(); c.configureScreen(640, 480)
                c.configureSurface("s", 0, 0, 640, 480, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
                val pixels = ByteArray(640 * 480)
                for (y in 0 until side) art.copyInto(pixels, (60 + y) * 640 + 100, y * side, y * side + side)
                val id = ImageAtlas.ensure(name, side, side, ArrayByteReader(art))
                val draw = byteArrayOf(1, id.toByte(), (id ushr 8).toByte(), (id ushr 16).toByte(), (id ushr 24).toByte(), 100, 0, 60, 0)
                val composite = c.applyAndComposite("s", ArrayByteReader(pixels), 0, 0, 640, 480, name, ArrayByteReader(draw))
                return BmpUtil.pack4bppFromGray8(composite.screenGray, 640, 480) to composite.draws
            }
            val black = ByteArray(640 * 480 / 2)
            fun show(screen: ByteArray, draws: Array<SurfaceCompositor.ScreenDraw>?): List<ByteArray> =
                planner.plan(screen, 640, 480, draws, ShellScene.EMPTY, 1).commands.also(glasses::apply)
            assertEquals(emptyList(), frame("preload-early", 99).let { (screen, draws) ->
                planner.preload(screen, 640, 480, draws, ShellScene.EMPTY, 6, null) }, "nothing to build on before the first frame")
            show(black, null)
            if (full) for (i in 0 until 20) { val (screen, draws) = frame("preload-fill-$i", i); show(screen, draws) }
            show(black, null)

            val (board, draws) = frame("preload-board", 1000)
            val preload = planner.preload(board, 640, 480, draws, ShellScene.EMPTY, 6, null)
            assertTrue(preload.any { it[0].toInt() == ResourceCacheState.UPLOAD_MODE })
            assertEquals(full, preload.any { it[0].toInt() == ResourceCacheState.EVICT_MODE })
            assertFalse(preload.any { it[0].toInt() == 26 || it[0].toInt() == DrawProtocol.PRESENT }, "draws and shows nothing")
            glasses.apply(preload)
            assertContentEquals(black, glasses.screen)
            glasses.apply(listOf(byteArrayOf(DrawProtocol.PRESENT.toByte())))
            assertContentEquals(black, glasses.composition, "what was on the screen still draws")
            assertEquals(emptyList(), planner.preload(board, 640, 480, draws, ShellScene.EMPTY, 6, null), "all there now")

            val shown = show(board, draws)
            assertFalse(shown.any { it[0].toInt() == ResourceCacheState.UPLOAD_MODE || it[0].toInt() == ResourceCacheState.EVICT_MODE })
            assertContentEquals(board, glasses.composition)
        }
    }
    @Test fun fullScreenSurfaceDepthShiftsThePresentedScreenPerLens() {
        val c = SurfaceCompositor()
        c.configureScreen(640, 480)
        c.configureSurface("app", 0, 0, 640, 480, 0, 0)
        c.configureSurface("glance", 0, 0, 640, 480, 900, 0)
        val board = ByteArray(640 * 480) { if (it % 640 in 100 until 110) 255.toByte() else 0 }
        c.submitSurface("glance", ArrayByteReader(board), 0, 0, 640, 480, "board")
        c.setSurfaceDepth("glance", 32)
        assertEquals(32, c.composite().shellScene.screenDepth)
        // Only the topmost visible surface counts, and only when it opaquely covers the screen.
        c.configureSurface("partial", 0, 0, 10, 10, 950, 0)
        assertEquals(0, c.composite().shellScene.screenDepth)
        c.setSurfaceVisible("partial", false)
        c.setSurfaceVisible("glance", false)
        assertEquals(0, c.composite().shellScene.screenDepth)
        c.setSurfaceVisible("glance", true)
        val composite = c.composite()
        val screen = BmpUtil.pack4bppFromGray8(composite.screenGray, 640, 480)
        for (right in listOf(false, true)) {
            val glasses = Glasses(right)
            glasses.composition.fill(-1) // stale pixels from an earlier frame
            glasses.apply(ScenePlanner(ResourceCacheState()).plan(screen, 640, 480, null, composite.shellScene, 1).commands)
            assertContentEquals(screen, glasses.screen)
            val output = DisplayListRenderer.Target(glasses.composition, 640, 480)
            val shift = if (right) -16 else 16
            assertEquals(15, output.get(100 + shift, 0)); assertEquals(0, output.get(99 + shift, 0))
            assertEquals(15, output.get(109 + shift, 479)); assertEquals(0, output.get(110 + shift, 479))
            assertEquals(0, output.get(if (right) 639 else 0, 240)) // cleared, not stale
        }
    }
    @Test fun addedDepthJoinsOrInsertsTheDepthField() {
        val copy = DrawProtocol.rectCopy(DrawProtocol.SCREEN, 0, 0, 4, 4, 0, 0)
        assertContentEquals(DrawProtocol.rectCopy(DrawProtocol.SCREEN, 0, 0, 4, 4, 0, 0, depth = 8), DrawProtocol.withAddedDepth(copy, 8))
        val targeted = DrawProtocol.image(3, 1, 2, target = 5, depth = -2)
        assertContentEquals(DrawProtocol.image(3, 1, 2, target = 5, depth = 6), DrawProtocol.withAddedDepth(targeted, 8))
        assertSame(copy, DrawProtocol.withAddedDepth(copy, 0))
        assertContentEquals(DrawProtocol.image(3, 1, 2, depth = 127), DrawProtocol.withAddedDepth(DrawProtocol.image(3, 1, 2, depth = 120), 16))
    }
    /** The bottom switcher's Depth setting: the shell scene's depth moves the screen, shell layers and selections together. */
    @Test fun shellSceneDepthShiftsTheWholePresentationButNotDimming() {
        val c = SurfaceCompositor()
        c.configureScreen(640, 480)
        c.configureSurface("app", 32, 0, 576, 480, 0, 0)
        c.submitSurface("app", ArrayByteReader(ByteArray(576 * 480) { if (it % 576 in 100 until 110) 255.toByte() else 0 }),
            0, 0, 576, 480, "stripe")
        // One white 2x1 shell layer at (200, 10), dimming what is under it, at layer depth -2; scene depth 8.
        val header = listOf(1, 1, 200, 10, 2, 1, 128, 0, -2).flatMap { listOf(it.toByte(), (it shr 8).toByte()) }.toByteArray()
        c.setShellScene(ArrayByteReader(header + byteArrayOf(-1, -1) + DrawProtocol.word(8)))
        val composite = c.composite()
        assertEquals(8, composite.shellScene.screenDepth)
        val calls = composite.shellScene.calls(640, 480, intArrayOf(1), IntArray(0))
        assertTrue(calls.any { it.contentEquals(DrawProtocol.lut(640, 480, 128)) }) // the dim stays whole-screen
        val screen = BmpUtil.pack4bppFromGray8(composite.screenGray, 640, 480)
        for (right in listOf(false, true)) {
            val glasses = Glasses(right)
            glasses.apply(ScenePlanner(ResourceCacheState()).plan(screen, 640, 480, null, composite.shellScene, 1).commands)
            val output = DisplayListRenderer.Target(glasses.composition, 640, 480)
            // Screen: half of 8 per lens. Layer: depth -2 + 8, so one pixel less than the screen's shift on each lens.
            val shift = if (right) -4 else 4
            val layerShift = if (right) -3 else 3
            assertEquals(0, output.get(131 + shift, 200)); assertTrue(output.get(132 + shift, 200) > 0)
            assertTrue(output.get(141 + shift, 200) > 0); assertEquals(0, output.get(142 + shift, 200))
            assertEquals(15, output.get(200 + layerShift, 10)); assertEquals(15, output.get(201 + layerShift, 10))
        }
        // The phone mirror shows the scene unshifted, so touches land where they look.
        val preview = assertNotNull(c.previewComposite()).gray
        assertEquals(0, preview[131].toInt() and 255); assertTrue((preview[132].toInt() and 255) > 0)
        // A covering surface's own depth still wins over the scene's.
        c.configureSurface("glance", 0, 0, 640, 480, 900, 0)
        c.setSurfaceDepth("glance", -16)
        assertEquals(-16, c.composite().shellScene.screenDepth)
    }
    /** #42: stacked modal-sized layers overflow the cache, so the frame bakes the bottom ones instead of throwing. */
    @Test fun shellOverTheResourceBudgetBakesBottomLayersAndRecovers() {
        val cache = ResourceCacheState(); val planner = ScenePlanner(cache)
        val gray = ByteArray(640 * 480) { 48 }; val app = BmpUtil.pack4bppFromGray8(gray, 640, 480)
        fun layer(key: Int, y: Int, h: Int, nibble: Int, depth: Int = 0) =
            ShellScene.Layer(key, 14, y, 612, h, 256, ByteArray(306 * h) { (nibble * 17).toByte() }, depth = depth)
        // Each 612x200 layer takes 60 KiB of the 320 KiB arena: five fit and six exceed it on their own.
        fun chrome(depth: Int) = layer(1, 444, 36, 7, depth)
        val modals = (0..5).map { layer(2 + it, 10 + 50 * it, 200, 8 + it, depth = if (it == 5) 4 else 0) }
        val overflow = ShellScene(listOf(chrome(6)) + modals)
        val plan = planner.plan(app, 640, 480, null, overflow, 1)
        assertEquals(2, plan.bakedLayers); assertFalse(plan.bakedSelections)
        assertTrue(plan.commands.all { it.size <= 65535 })
        assertTrue(cache.usedBytes() <= ResourceCacheState.CACHE_SIZE)
        // Baked layers lose their stereo depth; the live ones keep it.
        val expected = ShellScene(listOf(chrome(0)) + modals)
        val lenses = listOf(Glasses(), Glasses(true))
        for (glasses in lenses) {
            glasses.apply(plan.commands)
            assertContentEquals(BmpUtil.pack4bppFromGray8(expected.preview(gray, 640, 480, glasses.right), 640, 480), glasses.composition)
        }
        // Once the shell fits again, the next frame is fully live and the screen is the app's again.
        val fits = ShellScene(listOf(chrome(0), modals.last()))
        val next = planner.plan(app, 640, 480, null, fits, plan.nextFid)
        assertEquals(0, next.bakedLayers)
        for (glasses in lenses) {
            glasses.apply(next.commands)
            assertContentEquals(app, glasses.screen)
            assertContentEquals(BmpUtil.pack4bppFromGray8(fits.preview(gray, 640, 480, glasses.right), 640, 480), glasses.composition)
        }
    }
    @Test fun noisyFramesRemainBoundedAndResourceBudgetIs322KiB() {
        val cache=ResourceCacheState();val planner=ScenePlanner(cache);val glasses=Glasses()
        val app=ByteArray(640*480/2){(it*37).toByte()}
        val plan=planner.plan(app,640,480,null,ShellScene.EMPTY,1)
        assertTrue(plan.commands.all { it.size<=65535 });glasses.apply(plan.commands)
        assertContentEquals(app,glasses.screen);assertContentEquals(app,glasses.composition)
        assertEquals(2048+320*1024,ResourceCacheState.CACHE_SIZE)
    }
    /** Revision 35. Same calls and expectations as ClipTest in g2flash/tests/test_display_list.py. */
    @Test fun clipRectsNarrowEveryOpNestThroughListsAndMoveWithDepth() {
        val font = ByteArray(198); font[0] = 1; font[1 + 33 * 2] = 193.toByte(); hex("000202ffff").copyInto(font, 193)
        val resources = mutableMapOf(1 to hex("000404ffffffffffffffff"), 3 to font,
            5 to hex("0202000700" + "0400010000000f" + "0f00" + "04040900000002000200010008000f"),
            6 to hex("00040200000000"), 7 to hex("0201000e00080106000000040002000000" + "0f10"))
        fun draw(call: String, right: Boolean = false): DisplayListRenderer.Target {
            val target = DisplayListRenderer.Target(ByteArray(64) { 0x11 }, 16, 8)
            DisplayListRenderer(resources, rightLens = right).execute(DrawProtocol.sequence(listOf(hex(call))), target)
            return target
        }
        fun expect(target: DisplayListRenderer.Target, color: Int, inside: (Int, Int) -> Boolean) {
            for (y in 0 until 8) for (x in 0 until 16) assertEquals(if (inside(x, y)) color else 1, target.get(x, y), "($x, $y)")
        }
        expect(draw("040403000200" + "0a000a00" + "0100" + "0201" + "0f"), 15) { x, y -> x in 3..5 && y in 2..4 }
        expect(draw("0400" + "0100" + "ff020105" + "00" + "0f"), 15) { x, y -> x in 5..8 && y < 4 }
        expect(draw("0504" + "0100000002000100" + "0300" + "0000" + "0f" + "02" + "4141"), 15) { x, y -> y == 0 && x in 1..2 }
        expect(draw("0804" + "0400040004000200" + "0000" + "1000" + "0800" + "0000" + "0f10"), 15) { x, y -> x in 4..7 && y in 4..5 }
        expect(draw("0904" + "fefffeff04000400" + "09"), 9) { x, y -> x < 2 && y < 2 }
        expect(draw("0904" + "0300050003000100" + "09"), 9) { x, y -> y == 5 && x in 3..5 }
        expect(draw("0604" + "0100010001000600" + "0000000010000800" + "77".repeat(16)), 7) { x, y -> x == 1 && y in 1..6 }
        expect(draw("0204" + "0200020001000100" + "0100" + "0000" + "04000400" + "0000"), 15) { x, y -> x == 2 && y == 2 }
        expect(draw("0104" + "0100010002000100" + "00" + "000001" + "01" + "8f"), 15) { x, y -> y == 1 && x in 1..2 }
        expect(draw("0704" + "000000000a000300" + "0500"), 15) { x, y -> (x < 4 && y < 3) || (x == 9 && y < 2) }
        val deep = "0806" + "02" + "0000000004000400" + "0000" + "1000" + "0800" + "0000" + "0f10"
        expect(draw(deep), 15) { x, y -> x in 1..4 && y < 4 }
        expect(draw(deep, right = true), 15) { x, y -> x < 3 && y < 4 }
        // A target override starts unclipped: the whole resource fills, the screen stays.
        expect(draw("0704" + "0000000001000100" + "0700"), 15) { _, _ -> false }
        assertContentEquals(hex("000402ffffffff"), resources.getValue(6))
        expect(draw("0804" + "0400040000000000" + "0000" + "1000" + "0800" + "0000" + "0f10"), 15) { _, _ -> false }
        // Unknown flag bits, a truncated clip header, and the old s16 image layout all reject.
        for (bad in listOf("091000", "0904000000000100", "04000100020001000f")) assertFails(bad) { draw(bad) }
    }

    /**
     * Revision 45: draw op 10 and the animated clip flag. The same calls and pixels as LineTest's
     * shared golden in g2flash/tests/test_display_list.py (tests/line-vector.json there).
     */
    @Test fun linesAndAnimatedClipsMatchFirmwareOnBothLenses() {
        val sequence = hex("100007000a0001010e010f07000a000e0301030907000a000202020a0707000a00000b0f040c07000a000500080b0307000a000c0b09050e07000a007b0614060507000a000a7d0a140607000a007c7c140f0808000a020503080908020f000a04040004000600040000050f070a0b000a080600040c00090f090b0c000a0afd0b0205030d000d0b0d07000a00070707070408000a0093880000000f08000a00000000ac780f")
        val expected = mapOf(
            false to "18111311116111111f8ff3ffff6ffff111788131116d111119799839996d999111711181116d11cc117111381e61cc115555aaaaaa65555511711114cc81111111711222222211111171ccbbbb6e881111cc1111316e1181cc1111113161e118",
            true to "18111311116111111f8ff3ffff6ffff111788131116111d119799839996999d111711181116111dc117111381e61cc115555aaaaaa65555511711114cc81111122222223116811111171ccbbbb6e881111cc1111316e1181cc1111113161e118",
        )
        for ((right, pixels) in expected) {
            val bytes = ByteArray(96) { 0x11 }
            DisplayListRenderer(emptyMap(), rightLens = right).execute(sequence, DisplayListRenderer.Target(bytes, 16, 12))
            assertContentEquals(hex(pixels), bytes, "right=$right")
        }
    }

    @Test fun linesStepLikeAPerPixelReferenceUnderShiftsAndClips() {
        val random = Random(45)
        repeat(6000) { case ->
            val width = random.nextInt(1, 30); val height = random.nextInt(1, 20)
            val shift = random.nextInt(-5, 6)
            val clip = if (random.nextBoolean()) null else {
                val left = random.nextInt(-3, width + 1); val top = random.nextInt(-3, height + 1)
                intArrayOf(left, top, left + random.nextInt(0, width + 4), top + random.nextInt(0, height + 4))
            }
            val far = random.nextInt(40) == 0
            fun coordinate(size: Int) = if (far) random.nextInt(-5000, 5000) else random.nextInt(-12, size + 12)
            val x0 = coordinate(width); val y0 = coordinate(height); var x1 = coordinate(width); var y1 = coordinate(height)
            when (random.nextInt(6)) { 0 -> y1 = y0; 1 -> x1 = x0; 2 -> { x1 = x0; y1 = y0 } }
            val color = random.nextInt(16)
            val bytes = random.nextBytes((width + 1) / 2 * height)
            val expected = bytes.copyOf()
            val reference = DisplayListRenderer.Target(expected, width, height, 0, shift, clip)
            if (listOf(x0, y0, x1, y1).all { it in -DRAW_LINE_COORDINATE_LIMIT..DRAW_LINE_COORDINATE_LIMIT }) {
                // GrayImage.drawLine's stepping (app/graphics/image.ts), one pixel at a time.
                var x = x0; var y = y0
                val dx = kotlin.math.abs(x1 - x0); val sx = if (x0 < x1) 1 else -1
                val dy = -kotlin.math.abs(y1 - y0); val sy = if (y0 < y1) 1 else -1
                var error = dx + dy
                while (true) {
                    reference.put(x, y, color)
                    if (x == x1 && y == y1) break
                    val doubled = 2 * error
                    if (doubled >= dy) { error += dy; x += sx }
                    if (doubled <= dx) { error += dx; y += sy }
                }
            }
            DisplayListRenderer(emptyMap()).execute(DrawProtocol.sequence(listOf(DrawProtocol.line(x0, y0, x1, y1, color))),
                DisplayListRenderer.Target(bytes, width, height, 0, shift, clip))
            assertContentEquals(expected, bytes, "case $case")
        }
        val target = DisplayListRenderer.Target(ByteArray(8), 4, 4)
        fun run(call: String) = DisplayListRenderer(emptyMap()).execute(DrawProtocol.sequence(listOf(hex(call))), target)
        run("0a00" + "00000303" + "0f")
        // A color past 15, trailing or missing bytes, and both clip flags reject.
        for (bad in listOf("0a00" + "00000303" + "10", "0a00" + "00000303" + "0f00", "0a00" + "000003",
            "0a0c" + "0000000004000400" + "00000404" + "00000303" + "0f")) {
            assertFails(bad) { run(bad) }
        }
    }

    @Test fun animatedClipsAndLineEndsFollowTimeAndSaturate() {
        val width = DrawValue.Expression(hex("010832")) // min(elapsed, 8)
        val end = DrawValue.Expression(hex("010c32")) // min(elapsed, 12)
        val zero = DrawValue.Integer(0)
        val sequence = DrawProtocol.sequence(listOf(
            DrawProtocol.clear(15, clip = DrawClip.animated(zero, DrawValue.Integer(1), width, DrawValue.Integer(2))),
            DrawProtocol.line(DrawValue.Integer(2), zero, end, zero, 9),
        ))
        for (elapsed in 0L..20L) {
            val target = DisplayListRenderer.Target(ByteArray(32) { 0x33 }, 16, 4)
            val renderer = DisplayListRenderer(emptyMap())
            renderer.execute(sequence, target, elapsedMs = elapsed)
            assertEquals(elapsed < 12, renderer.animationPending)
            val w = minOf(elapsed.toInt(), 8); val last = minOf(elapsed.toInt(), 12)
            for (y in 0 until 4) for (x in 0 until 16) {
                val expected = if (y == 0 && x in minOf(2, last)..maxOf(2, last)) 9 else if (y in 1..2 && x < w) 15 else 3
                assertEquals(expected, target.get(x, y), "elapsed $elapsed ($x, $y)")
            }
        }
        // The same cases as the firmware's: a value outside its fixed field's range empties the clip.
        val cases = listOf(listOf(0, 0, -5, 4) to 0, listOf(0, 0, 4, -1) to 0, listOf(0, 0, 1000000, 1000000) to 0,
            listOf(-2000000000, 0, 2000000000, 4) to 0, listOf(2000000000, 0, 2000000000, 4) to 0,
            listOf(-1000, -1000, 1008, 1002) to 16, listOf(15, 3, 2000000000, 2000000000) to 0,
            listOf(-32768, -32768, 65535, 65535) to 64, listOf(-32769, 0, 65535, 4) to 0, listOf(0, 0, 65536, 4) to 0,
            listOf(15, 3, 65535, 65535) to 1)
        for ((fields, filled) in cases) {
            val target = DisplayListRenderer.Target(ByteArray(32), 16, 4)
            val (x, y, w, h) = fields.map { DrawValue.Integer(it) }
            DisplayListRenderer(emptyMap()).execute(DrawProtocol.sequence(listOf(DrawProtocol.clear(15, clip = DrawClip.animated(x, y, w, h)))), target)
            assertEquals(filled, (0 until 64).count { target.get(it % 16, it / 16) == 15 }, fields.toString())
        }
    }
}
