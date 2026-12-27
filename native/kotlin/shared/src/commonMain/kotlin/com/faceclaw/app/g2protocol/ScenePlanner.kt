package com.faceclaw.app

import kotlin.jvm.JvmOverloads

/**
 * The delta base contains only app pixels, except in frames that bake shell content (see [plan]).
 * Shell resources are composed at presentation.
 */
class ScenePlanner(
    private val cache: ResourceCacheState,
    private val platform: ProtocolPlatform = protocolPlatform(),
) {
    /**
     * [bakedLayers] and [bakedSelections] say what a frame over the resource budget baked into its
     * pixels. [timing] says where the planning time went, for the frame log.
     */
    class Plan(val commands: List<ByteArray>, val nextFid: Int, val bakedLayers: Int = 0, val bakedSelections: Boolean = false,
        val timing: String = "")
    private val owned = HashMap<String, CachedResource>()
    private val pixels = HashMap<String, ByteArray>()
    private var previous: ByteArray? = null
    private var screenWidth = 0
    private var screenHeight = 0
    private var epoch = -1
    private var root = -1

    /**
     * What the glasses hold once every command planned so far has run, for the start of a screen
     * recording. After a cache reset nothing is known until the next plan, which reseeds it all.
     */
    fun deviceState(): ScreenRecorder.DeviceState {
        val current = epoch == cache.generation
        val resources = cache.residentResources().entries.sortedBy { it.key }.map { (id, resource) ->
            // A surface's resource is its zero-filled creation; the pixels drawn into it since are here.
            val drawn = resource.owner?.let { pixels[it] }
            val data = if (current && drawn != null && drawn.size < resource.bytes.size)
                resource.bytes.copyOfRange(0, resource.bytes.size - drawn.size) + drawn
                else resource.bytes
            ScreenRecorder.DeviceState.Resource(id, data, resource.owner)
        }
        return ScreenRecorder.DeviceState(
            ScreenRecorder.LENS_BOTH, screenWidth, screenHeight,
            if (current) previous?.copyOf() else null,
            if (current && root >= 0) root else DrawProtocol.SCREEN,
            resources,
        )
    }

    /**
     * When the shell's surfaces and retained drawings don't all fit the resource budget, the frame
     * bakes the bottom of the scene into its screen pixels until the rest fits: first the scene's
     * own retained drawings, then layers from the bottom (the chrome) up, so the top overlay stays
     * a live surface longest. A frame that can't be planned even fully flattened throws, leaving
     * the cache and this planner as they were. [finalCall] runs last in the root list, even
     * if other drawings had to be baked into the pixels.
     */
    @JvmOverloads
    fun plan(
        screen: ByteArray, width: Int, height: Int, draws: Array<SurfaceCompositor.ScreenDraw>?,
        scene: ShellScene, firstId: Int, textures: Boolean = true, incremental: Boolean = true,
        multiRect: Boolean = true, maxRects: Int = 6, finalCall: ByteArray? = null,
    ): Plan {
        require(width in 1..640 && height in 1..480)
        if (epoch != cache.generation) { previous = null; pixels.clear(); root = -1; epoch = cache.generation }
        require(screen.size == ((width + 1) / 2) * height)
        if (width != screenWidth || height != screenHeight) previous = null
        screenWidth = width; screenHeight = height
        val rollback = cache.checkpoint()
        try {
            planScene(screen, width, height, draws, scene, firstId, textures, incremental, multiRect, maxRects, finalCall)?.let { return it }
            for (layerCount in 0..scene.layers.size) {
                if (layerCount == 0 && scene.selections.isEmpty()) continue
                rollback()
                val kept = ShellScene(scene.layers.drop(layerCount), screenDepth = scene.screenDepth)
                planScene(screen, width, height, draws, kept, firstId, textures, incremental, multiRect, maxRects, finalCall) {
                    scene.flatten(screen, width, height, layerCount)
                }?.let { return Plan(it.commands, it.nextFid, layerCount, scene.selections.isNotEmpty(), it.timing) }
            }
            error("Shell scene exceeds the resource budget even fully flattened")
        } catch (t: Throwable) {
            rollback()
            throw t
        }
    }

    /**
     * One attempt at [plan], or null if [scene] doesn't fit the budget. [baked] supplies the
     * screen pixels once the shell fits. Planner state changes only when the attempt succeeds.
     */
    private fun planScene(
        screen: ByteArray, width: Int, height: Int, draws: Array<SurfaceCompositor.ScreenDraw>?,
        scene: ShellScene, firstId: Int, textures: Boolean, incremental: Boolean, multiRect: Boolean,
        maxRects: Int, finalCall: ByteArray?, baked: (() -> ByteArray)? = null,
    ): Plan? {
        val commands = ArrayList<ByteArray>()
        val keys = scene.layers.map { "shell:${it.key}:${it.width}x${it.height}" }
        val surfaces = scene.layers.mapIndexed { i, layer ->
            owned[keys[i]] ?: CachedResource(DrawProtocol.rawImage(layer.width, layer.height), keys[i])
        }
        val selectedResources = scene.retainedResources
        cache.pin(surfaces + selectedResources)
        val absent = surfaces.map { cache.resourceId(it) < 0 }
        val prepared = cache.prepare(surfaces + selectedResources)
        if (prepared.any { it < 0 }) return null
        val ids = prepared.copyOfRange(0, surfaces.size)
        val selectedIds = prepared.copyOfRange(surfaces.size, prepared.size)
        val startedAt = platform.elapsedRealtimeMs()
        val frame = baked?.invoke() ?: screen
        commands.addAll(cache.drainCommands())
        val rootCalls = scene.calls(width, height, ids, selectedIds)
        // Every draw of the frame, into the surfaces and then the screen, goes out as one message
        // (one write and one ACK; more only past the message size limit): uploads the draws need
        // are sent ahead of it.
        val drawCalls = ArrayList<ByteArray>()
        for ((i, layer) in scene.layers.withIndex()) {
            val old = if (absent[i]) null else pixels[keys[i]]
            drawCalls.addAll(pixelCalls(old, layer.packed, layer.width, layer.height, ids[i]))
        }
        val surfaceCalls = drawCalls.size
        val surfacesDoneAt = platform.elapsedRealtimeMs()
        val base = if (incremental) previous else null
        val texture = if (textures) TexturePlanner.plan(base, frame, width, height, draws, cache, firstId, multiRect, maxRects, platform) else null
        if (texture != null) {
            commands.addAll(texture.resourceCommands)
            drawCalls.addAll(DrawProtocol.fromOptimized(texture.payload, width, height))
        } else drawCalls.addAll(pixelCalls(base, frame, width, height, null))
        commands.addAll(DrawProtocol.messages(drawCalls))
        val screenDoneAt = platform.elapsedRealtimeMs()
        val list = CachedResource(DrawProtocol.displayList(if (finalCall == null) rootCalls else rootCalls + finalCall))
        val rootId = cache.prepare(listOf(list))[0]
        if (rootId < 0) return null
        commands.addAll(cache.drainCommands())
        cache.pin(surfaces + selectedResources + list)
        val evicted = commands.any { it[0].toInt() == ResourceCacheState.EVICT_MODE }
        if (evicted) commands.add(0, DrawProtocol.root(DrawProtocol.SCREEN))
        if (root != rootId || evicted) commands.add(DrawProtocol.root(rootId))
        commands.add(byteArrayOf(DrawProtocol.PRESENT.toByte()))
        // A surface this scene leaves out (the chrome, while the display is blanked) keeps its
        // pixels on the glasses for as long as it stays in the cache, so what was drawn into it
        // is remembered for that long too: when it comes back, only what changed is redrawn.
        for ((i, key) in keys.withIndex()) { owned[key] = surfaces[i]; pixels[key] = scene.layers[i].packed }
        owned.entries.retainAll { cache.resourceId(it.value) >= 0 }
        pixels.keys.retainAll(owned.keys)
        root = rootId; previous = frame.copyOf()
        val doneAt = platform.elapsedRealtimeMs()
        val timing = "surfaces=" + (surfacesDoneAt - startedAt) + "ms (" + scene.layers.size + " layers, " + surfaceCalls + " boxes)" +
            " screen=" + (screenDoneAt - surfacesDoneAt) + "ms" + (texture?.let { " (" + describe(it) + ")" } ?: " (pixels only)") +
            " list=" + (doneAt - screenDoneAt) + "ms commands=" + commands.size + " (" + commands.sumOf { it.size } + "B)"
        return Plan(commands, texture?.nextFid ?: firstId, timing = timing)
    }

    /** What the texture planner did with the screen, and its own split of the time. */
    private fun describe(result: TexturePlanner.Result): String =
        "rects=" + result.rectsMs + " match=" + result.matchMs + " cache=" + result.cacheMs + " punch=" + result.punchMs +
            " encode=" + result.encodeMs + "ms; " + (if (result.fullFrame) "full frame" else result.rectCount.toString() + " rects") +
            ", " + result.drawnGlyphs + " glyphs in " + result.runCount + " runs, " + result.drawnImages + " images, " +
            result.fwGlyphs + " stock glyphs, " + result.bakedCandidates + " baked, uploads " + result.uploadBytes + "B"

    /**
     * The uploads [plan] would need to show this frame next, without drawing any of it: what is on
     * the screen, and what the next [plan] starts from, stay as they are. Empty when the glasses
     * already hold everything, before the first frame, and for a scene with shell layers.
     */
    fun preload(
        screen: ByteArray, width: Int, height: Int, draws: Array<SurfaceCompositor.ScreenDraw>?,
        scene: ShellScene, maxRects: Int, finalCall: ByteArray?,
    ): List<ByteArray> {
        if (epoch != cache.generation || root < 0 || width != screenWidth || height != screenHeight) return emptyList()
        if (scene.layers.isNotEmpty()) return emptyList()
        val rollback = cache.checkpoint()
        try {
            val commands = ArrayList<ByteArray>()
            val drawings = cache.prepare(scene.retainedResources)
            commands.addAll(cache.drainCommands())
            TexturePlanner.plan(previous, screen, width, height, draws, cache, 1, true, maxRects, platform)
                ?.let { commands.addAll(it.resourceCommands) }
            // A drawing that doesn't fit is baked into the pixels by [plan], so its list is another one.
            if (drawings.none { it < 0 }) {
                val calls = scene.calls(width, height, IntArray(0), drawings)
                cache.prepare(listOf(CachedResource(DrawProtocol.displayList(if (finalCall == null) calls else calls + finalCall))))
                commands.addAll(cache.drainCommands())
            }
            // The current root list is pinned, so it stays, but an eviction needs it detached.
            if (commands.any { it[0].toInt() == ResourceCacheState.EVICT_MODE }) {
                commands.add(0, DrawProtocol.root(DrawProtocol.SCREEN))
                commands.add(DrawProtocol.root(root))
            }
            return commands
        } catch (t: Throwable) {
            rollback()
            throw t
        }
    }

    private fun pixelCalls(old: ByteArray?, next: ByteArray, width: Int, height: Int, target: Int?): List<ByteArray> {
        val stride = (width + 1) / 2
        if (old != null && old.contentEquals(next)) return emptyList()
        val calls = ArrayList<ByteArray>()
        for (top in 0 until height step 32) {
            val rows = minOf(32, height - top)
            if (old != null && sameBytes(old, next, top * stride, (top + rows) * stride)) continue
            var left = width; var right = -1
            for (y in top until top + rows) for (x in 0 until width) {
                val p = y * stride + x / 2; val shift = if (x % 2 == 0) 4 else 0
                if (old == null || (((old[p].toInt() xor next[p].toInt()) ushr shift) and 15) != 0) { left = minOf(left, x); right = maxOf(right, x) }
            }
            if (right < left) continue
            if (width % 4 == 0 && rows % 2 == 0) { left = left / 4 * 4; right = minOf(width, ((right + 4) / 4) * 4) - 1 }
            calls.add(DrawProtocol.bbox(next, stride, left, top, right - left + 1, rows, target))
        }
        return calls
    }
    private fun sameBytes(a: ByteArray, b: ByteArray, from: Int, to: Int): Boolean {
        var i = from
        while (i < to) {
            if (a[i] != b[i]) return false
            i++
        }
        return true
    }
}
