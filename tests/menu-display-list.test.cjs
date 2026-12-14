const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const ts=require('typescript');
const graphics=require('../.test-build/app/graphics/image.js');
const planes=require('../.test-build/app/graphics/plane.js');
const wire=require('../.test-build/app/graphics/presentation-wire.js');
const {encodeShellScene}=require('../.test-build/app/graphics/shell-scene.js');
function load(file,modules) {
  const context={exports:{},require:name=>{assert.ok(name in modules, name);return modules[name];}};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,context);
  return context.exports;
}
const font={lineHeight:12,ascent:10,descent:2,measureText:text=>text.length*4,
  drawText:(image,x,y,text,value)=>{for(let i=0;i<text.length;i++) image.fillRect(x+i*4,y+2,2,6,value);}};
const menuCore=load('app/ui/menu-core.ts',{
  '../graphics/image':graphics,'./menu-highlight-motion': require('../.test-build/app/ui/menu-highlight-motion.js'), '../graphics/menu-scroll-list': require('../.test-build/app/graphics/menu-scroll-list.js'), './menu-scroll-motion': require('../.test-build/app/ui/menu-scroll-motion.js'), '../graphics/draw-expression': require('../.test-build/app/graphics/draw-expression.js'),
});
const {MenuLayer,TextPageLayer,menuHeadingItem}=load('app/ui/menu.ts',{
  './menu-animation-pref': require('../.test-build/app/ui/menu-animation-pref.js'), './animation-speed': require('../.test-build/app/ui/animation-speed.js'), '../native/settings-store': { getStringSetting: (_key, fallback) => fallback }, '../graphics/screen-size': { screenWidth: () => 640, screenHeight: () => 480 },
  '../graphics/image':graphics,'../graphics/textwrap':{wrapText:(_font,text)=>text.split('\n')},'../graphics/ui-fonts':{getDefaultSmallFont:()=>font},
  '../util/numeric-util':{clamp:(n,a,b)=>Math.max(a,Math.min(b,n))},'./gestures':{},
  './menu-highlight-motion': require('../.test-build/app/ui/menu-highlight-motion.js'), '../graphics/menu-scroll-list': require('../.test-build/app/graphics/menu-scroll-list.js'), './menu-scroll-motion': require('../.test-build/app/ui/menu-scroll-motion.js'), '../graphics/draw-expression': require('../.test-build/app/graphics/draw-expression.js'),
    './metrics':require('../.test-build/app/ui/metrics.js'),'./menu-core':menuCore,
});
const {prepareFrameDraws}=load('app/graphics/glyph-wire.ts',{'./presentation-wire':wire,'../native/texture-atlas':{textureAtlasAvailable:()=>false}});
function menu() {
  const layer=new MenuLayer(null,[{label:'FIRST',onSelect(){}},{label:'SECOND',onSelect(){}}],{x:0,y:0,width:80,minHeight:70,maxHeight:80,squareCorners:true});
  const context={stack:{getBaseSize:()=>({width:80,height:80}),isFocused:()=>true}};
  return {layer,paint:()=>layer.paint(context,()=>new graphics.GrayImage(80,80)),context};
}

test('a positional click activates the row under the pointer, with no action on headings, gaps or disabled rows', async () => {
  const activated = [];
  const item = (label, disabled) => ({ label, disabled, onSelect: () => activated.push(label) });
  const layer = new MenuLayer('Menu', [item('First'), menuHeadingItem('Section'), item('Disabled', true), item('Last')],
    { x: 10, y: 8, width: 80, minHeight: 130, maxHeight: 130 });
  const context = { stack: { getBaseSize: () => ({ width: 110, height: 160 }), isFocused: () => true } };
  layer.paint(context, () => new graphics.GrayImage(110, 160));
  const { listRowHeight, menuTitleHeight } = require('../.test-build/app/ui/metrics.js');
  const row = listRowHeight(font);
  const top = 8 + menuTitleHeight(font) + 8;
  assert.equal(layer.selectedIndex, 0);
  for (const [x, y] of [[6, top + row * 3 + 3], [24, top - 1], [24, top + row - 1],
    [24, top + row + 3], [24, top + row * 2 + 3], [24, top + row * 4 + 3]]) {
    assert.equal(await layer.hitTest(x, y, context), true);
  }
  assert.deepEqual(activated, []);
  assert.equal(layer.selectedIndex, 0);
  assert.equal(await layer.hitTest(24, top + row * 3 + 3, context), true);
  assert.deepEqual(activated, ['Last']);
  assert.equal(layer.selectedIndex, 3);
});
test('menu draws the selected text in place under a retained rounded highlight',async()=>{
  const m=menu(),image=m.paint(),row=image.draws.find(d=>d.presentation);
  assert.equal(row.presentation.depth,0);assert.equal(row.presentation.displayList.calls[0].radius,8);
  assert.deepEqual(row.presentation.displayList.resources,[]);assert.ok(image.withDrawsBaked(false).pixels.some(v=>v===255));
  const flat=planes.flattenPlanesWithDraws([{image,x:0,y:0}]);
  const records=wire.presentationRecords(prepareFrameDraws(flat.draws));assert.equal(records.length,1);
  await m.layer.handleInput({type:'scroll-down'},m.context);
  const next=m.paint().draws.find(d=>d.presentation);assert.ok(next.y>row.y);assert.equal(next.presentation.depth,0);
});
test('shell menu selection survives serialization',()=>{
  const image=menu().paint(),bytes=encodeShellScene([{image,x:0,y:0,shellKey:7}]);
  assert.equal(new DataView(bytes.buffer).getUint16(14,true),1);
});
test('later opaque planes add an occlusion to a replayed selection',()=>{
  const image=menu().paint(),row=image.draws.find(d=>d.presentation),cover=new graphics.GrayImage(10,8,1);
  const flat=planes.flattenPlanesWithDraws([{image,x:0,y:0},{image:cover,x:row.x+10,y:row.y+2}]);
  const records=wire.presentationRecords(prepareFrameDraws(flat.draws));assert.ok(records[0].displayList.calls.some(c => c.op === 2 && c.resource === 65535));
});
test('a replayed image is occluded only by later planes drawn into the screen, as rows merged into rectangles',()=>{
  const base=new graphics.GrayImage(40,20,0);
  base.drawDepthImage(new graphics.GrayImage(10,6,200),4,4,0);
  const replayed=(stack)=>planes.flattenPlanesWithDraws(stack).draws.find(d=>d.presentation&&d.presentation.mode==='image').presentation;
  const cover=new graphics.GrayImage(4,3,1),clear=new graphics.GrayImage(4,3,0);
  // Nothing above it: nothing to restore (and no pixel of the frame is scanned for it).
  assert.deepEqual(replayed([{image:base,x:0,y:0}]).occlusions,[]);
  // An opaque block above: its three rows merge into one rectangle, clipped to the image.
  assert.deepEqual(replayed([{image:base,x:0,y:0},{image:cover,x:6,y:5}]).occlusions,[{x:6,y:5,width:4,height:3}]);
  assert.deepEqual(replayed([{image:base,x:0,y:0},{image:cover,x:12,y:8}]).occlusions,[{x:12,y:8,width:2,height:2}]);
  // A plane below, a transparent one above, and one replayed at a depth of its own cover nothing.
  assert.deepEqual(replayed([{image:cover,x:6,y:5},{image:base,x:0,y:0}]).occlusions,[]);
  assert.deepEqual(replayed([{image:base,x:0,y:0},{image:clear,x:6,y:5}]).occlusions,[]);
  assert.deepEqual(replayed([{image:base,x:0,y:0},{image:cover,x:6,y:5,depth:4}]).occlusions,[]);
  // Two blocks above, one of them outside the image.
  assert.deepEqual(replayed([{image:base,x:0,y:0},{image:cover,x:4,y:4},{image:cover,x:30,y:12}]).occlusions,[{x:4,y:4,width:4,height:3}]);
});

const {LayerStack,noopLayerActions}=load('app/ui/layers.ts',{
  './viewport':require('../.test-build/app/ui/viewport.js'),
  '../graphics/image':graphics,'../graphics/plane':planes,'../native/frame-timings':{spanCurrent:(_name,fn)=>fn()},'../graphics/screen-size':{screenWidth:()=>640,screenHeight:()=>480},'./gestures':{},
});
test('a pinch clicks only the pointed entry of the open submenu', async () => {
  const { NeuralBandModalities } = require('../.test-build/app/g2/neural-band-modalities.js');
  const calls = [];
  const bounds = { width: 120, height: 160 };
  const makeImage = () => new graphics.GrayImage(bounds.width, bounds.height);
  const stack = new LayerStack({
    paint: makeImage,
    hitTest: () => { calls.push('underneath'); return true; },
  }, noopLayerActions, bounds);
  stack.push(new MenuLayer(null, ['First', 'Second'].map(label => ({ label, onSelect: () => calls.push(label) })),
    { x: 16, y: 22, width: 88, minHeight: 64, maxHeight: 64 }));
  stack.paint();
  let click;
  const pointer = new NeuralBandModalities({
    setPointer: () => true, pointerChanged() {}, pointerBack() {}, bounds: () => bounds,
    pointerClick(x, y) { click = stack.hitTest(x, y); },
  });
  pointer.togglePointer();
  pointer.onPointer([0, 1, 0, -6.5, 2, 1.1, 1, 0, 2, 1.2, 0, 0]);
  await click;
  assert.deepEqual(calls, ['Second']);
  pointer.onPointer([0, 2, 45, 0, 2, 2.1, 1, 0, 2, 2.2, 0, 0]);
  await click;
  assert.deepEqual(calls, ['Second']);
});
test('context menu surface and selected row both use +4 without changing the app screen',()=>{
  const base=new graphics.GrayImage(100,90,96);
  const stack=new LayerStack({paint:()=>base},noopLayerActions,{width:100,height:90});
  stack.push(new MenuLayer(null,[{label:'FIRST',onSelect(){}}],{x:10,y:8,width:80,minHeight:70,maxHeight:70,depth:4}));
  const frame=planes.flattenPlanesWithDraws(stack.paint());
  assert.deepEqual(frame.image.pixels,base.pixels);
  const records=wire.presentationRecords(prepareFrameDraws(frame.draws));
  assert.deepEqual(records.map(r=>r.depth),[4,4]);assert.equal(records[0].mode,'masked-image');
  stack.pop();const closed=planes.flattenPlanesWithDraws(stack.paint());
  assert.deepEqual(closed.image.pixels,base.pixels);
  assert.deepEqual(wire.presentationRecords(prepareFrameDraws(closed.draws)),[]);
});
test('a submenu that replaces its parent menu skips the parent plane and dims the content once',()=>{
  const base=new graphics.GrayImage(100,90,200);
  const stack=new LayerStack({paint:()=>base},noopLayerActions,{width:100,height:90});
  const layout={x:10,y:8,width:80,minHeight:70,maxHeight:70,dimUnderneath:0.5};
  class SubmenuLayer extends MenuLayer { replacesLayerBelow(below) { return below instanceof MenuLayer; } }
  const parent=new MenuLayer('PARENT',[{label:'SUB',onSelect(){}}],layout);
  stack.push(parent);
  stack.push(new SubmenuLayer('CHILD',[{label:'ITEM',onSelect(){}}],layout));
  stack.push(new SubmenuLayer('GRANDCHILD',[{label:'ITEM',onSelect(){}}],layout));
  const painted=stack.paint();
  assert.equal(painted.length,2);
  assert.equal(painted[0].image.pixels[0],100);
  assert.equal(stack.baseDim(),0.5);
  stack.pop();stack.pop();
  assert.equal(stack.paint().length,2);
});
test('heading rows label a section and are never selected',async()=>{
  const picked=[];
  const row=label=>({label,onSelect(){picked.push(label);}});
  const layer=new MenuLayer(null,[menuHeadingItem('First'),row('A'),row('B'),menuHeadingItem('Second'),row('C')],
    {x:0,y:0,width:120,minHeight:150,maxHeight:150,squareCorners:true,showBorder:false});
  const context={stack:{getBaseSize:()=>({width:120,height:150}),isFocused:()=>true}};
  const paint=()=>layer.paint(context,()=>new graphics.GrayImage(120,150));
  const move=async type=>{await layer.handleInput({type},context);paint();return layer.selectedIndex;};
  // The highlight starts below the first heading and steps over the second, both ways and when wrapping.
  paint();assert.equal(layer.selectedIndex,1);
  assert.equal(await move('scroll-down'),2);
  assert.equal(await move('scroll-down'),4);
  assert.equal(await move('scroll-down'),1);
  assert.equal(await move('scroll-up'),4);
  assert.equal(await move('scroll-up'),2);
  await layer.handleInput({type:'click'},context);assert.deepEqual(picked,['B']);
  // A heading asked for by index lands on the row under it.
  layer.selectItem(3);assert.equal(layer.selectedIndex,4);
  // Headings draw dim, in capitals (4px per character in this font), in the rows' text column.
  const image=paint().withDrawsBaked(false),inkAt=y=>{const xs=[];for(let x=0;x<120;x++) if(image.pixels[y*120+x]>=8) xs.push([x,image.pixels[y*120+x]]);return xs;};
  const heading=inkAt(8+4+2),unselected=inkAt(8+20+4+2);
  assert.equal(heading[0][0],unselected[0][0]);
  assert.ok(heading.every(([,value])=>value===90));assert.ok(unselected.every(([,value])=>value===200));
  assert.equal(heading.length,'FIRST'.length*2);
});
test('text page paints at the stack size, not the lens size',()=>{
  // An app window's stack is its viewport; a lens-sized plane is rejected by
  // the compositor as larger than the window surface.
  const stack=new LayerStack({paint:()=>new graphics.GrayImage(576,260)},noopLayerActions,{width:576,height:260});
  stack.push(new TextPageLayer('Array status','Left: no status yet\nRight: no status yet'));
  const painted=stack.paint();
  assert.equal(painted.length,1);
  assert.equal(painted[0].image.width,576);assert.equal(painted[0].image.height,260);
});
test('system menu bridge shifts its surface and selected row together by +4',()=>{
  const image=menu().paint(),bytes=encodeShellScene([{image,x:8,y:0,shellKey:7,depth:4}]);
  const view=new DataView(bytes.buffer),w=view.getUint16(8,true),h=view.getUint16(10,true);
  assert.equal(view.getInt16(16,true),4);
  assert.equal(wire.readPresentation(bytes,18+w*h).selection.depth,4);
});
test('unselected sidebar icons retain -2 depth through shell cropping, including attention badges',()=>{
  const shellScene=require('../.test-build/app/graphics/shell-scene.js');
  const {ShellChromeLayer}=load('app/ui/shell/chrome-layer.ts',{
    '../../graphics/shell-scene':shellScene,'../../graphics/image':graphics,'../../graphics/display-list':require('../.test-build/app/graphics/display-list.js'),
    '../../graphics/screen-size':{isRayNeoIoConfigured:()=>false},
    '../../graphics/ui-fonts':{getDefaultSmallFont:()=>font,getDefaultMediumFont:()=>font},
    '../../graphics/textwrap':{},'./ambient-cards':{},'../../graphics/battery':{},
    '../../native/notification-icons':{},'../../native/notification-icon-size':{notificationIconSize:()=>25},'../../native/phone-battery':{},'../../util/render-freshness':{},
    '../../graphics/icons':{},'../dashboard-settings':{},'../clock-format':{},'../../graphics/bdffont':{},
    '../layers':{LayerStack},'../menu':{scrollToKeepSelectionVisible:()=>0},'../metrics':{},
    './geometry':{MIN_WINDOW_HEIGHT:280,minWindowHeight:()=>280,screenWidth:()=>640,screenHeight:()=>480,minWindowTop:()=>0,windowTop:()=>0,SHELL_OPAQUE_BLACK:1,SIDEBAR_WIDTH:64,TOP_BAR_HEIGHT:24,
      switcherSingleRowHeight:()=>36,switcherPosition:()=>'left',switcherRect:()=>({x:0,y:0,width:64,height:280})},
  });
  const state={selectedIndex:0,focus:'sidebar',windows:[0,1,2].map(n=>({attention:n===1,drawIcon:(image,x,y)=>image.fillRect(x,y,4,4,240)}))};
  const chrome=new ShellChromeLayer(()=>state),image=new graphics.GrayImage(640,480);
  chrome.drawSidebar(image,state);
  assert.deepEqual(Array.from(image.draws.filter(d=>d.presentation),d=>d.presentation.depth),[-2,-2]);
  const crop=shellScene.shellCrop(image,0,0,64,280,1),bytes=encodeShellScene([crop]);
  const view=new DataView(bytes.buffer),w=view.getUint16(8,true),h=view.getUint16(10,true);
  assert.equal(view.getUint16(14,true),2);
  const first=wire.readPresentation(bytes,18+w*h),second=wire.readPresentation(bytes,first.end);
  assert.deepEqual([first.selection.depth,second.selection.depth],[-2,-2]);
  state.selectedIndex=1;const next=new graphics.GrayImage(640,480);chrome.drawSidebar(next,state);
  assert.equal(next.draws.filter(d=>d.presentation).length,2);
});
test('shell modal carries its inner menu highlight animation instead of baking its first frame',async()=>{
  const {ShellModalLayer}=load('app/ui/shell/modal-layer.ts',{
    '../viewport':require('../.test-build/app/ui/viewport.js'),
    '../../graphics/image':graphics,'../../graphics/plane':planes,'../gestures':{},'../layers':load('app/ui/layers.ts',{
      './viewport':require('../.test-build/app/ui/viewport.js'),
      '../graphics/image':graphics,'../graphics/plane':planes,'../native/frame-timings':{spanCurrent:(_name,fn)=>fn()},'../graphics/screen-size':{screenWidth:()=>640,screenHeight:()=>480},
      './gestures':{isDirectionalInput:()=>false},
    }),
    './geometry':{appViewportSize:()=>({width:120,height:110}),appViewportRect:()=>({x:10,y:20,width:120,height:110}),SHELL_OPAQUE_BLACK:1},
  });
  const modal=new ShellModalLayer(menu().layer,noopLayerActions),paint=()=>modal.paint({},()=>new graphics.GrayImage(200,200));
  const bare=menu().paint().draws.find(d=>d.presentation),before=paint().draws.find(d=>d.presentation);
  assert.equal(before.x,bare.x+28);assert.equal(before.y,bare.y+38); // translated into the box interior
  await modal.handleInput({type:'scroll-down'},{});
  const image=paint(),row=image.draws.find(d=>d.presentation);
  assert.ok(row.y>before.y);assert.ok(row.presentation.displayList.timeline,'the slide stays a timed display list');
  assert.ok(image.withDrawsBaked(false).pixels.some(v=>v===255),'selected text is in the modal surface, under the box');
});
test('shell crop widens a fractional rect (TTF-measured status bar) to whole pixels',()=>{
  const {shellCrop}=require('../.test-build/app/graphics/shell-scene.js'),image=new graphics.GrayImage(576,288,7);
  const crop=shellCrop(image,400.5,250,175.5,15,2);
  assert.deepEqual([crop.x,crop.y,crop.image.width,crop.image.height],[400,250,176,15]);
  assert.ok(crop.image.pixels.every(v=>v===7));
});

test('a stack without its own size follows the screen when the glasses type changes',()=>{
  // The shell's stack is built once per process; re-pairing a G2 after a
  // RayNeo iO must not leave its overlays painting on a 540x220 canvas.
  const screen={width:540,height:220};
  const {LayerStack}=load('app/ui/layers.ts',{
    './viewport':require('../.test-build/app/ui/viewport.js'),
    '../graphics/image':graphics,'../graphics/plane':planes,'../native/frame-timings':{spanCurrent:(_name,fn)=>fn()},
    '../graphics/screen-size':{screenWidth:()=>screen.width,screenHeight:()=>screen.height},'./gestures':{},
  });
  const stack=new LayerStack({paint:()=>new graphics.GrayImage(screen.width,screen.height,0)},noopLayerActions);
  stack.push({paint:(_ctx,below)=>below(),handleInput:async()=>{}});
  // JSON: the stack's arrays and objects come from the vm's realm.
  const sizes=()=>JSON.parse(JSON.stringify(stack.paint().map(p=>[p.image.width,p.image.height])));
  assert.deepEqual(sizes(),[[540,220],[540,220]]);
  screen.width=640;screen.height=480;
  const plain=value=>JSON.parse(JSON.stringify(value));
  const unbordered={edges:{top:'offscreen',right:'offscreen',bottom:'offscreen',left:'offscreen'},padding:{top:0,right:0,bottom:0,left:0}};
  assert.deepEqual(plain(stack.getBaseSize()),{width:640,height:480,...unbordered});
  assert.deepEqual(sizes(),[[640,480],[640,480]]);
  // An explicit size (a window's viewport, the modal's interior) stays put;
  // given bare, nothing borders it, so it suggests no padding.
  const sized=new LayerStack({paint:()=>new graphics.GrayImage(100,90,0)},noopLayerActions,{width:100,height:90});
  screen.width=540;screen.height=220;
  assert.deepEqual(plain(sized.getBaseSize()),{width:100,height:90,...unbordered});
  // A host that says what its edges touch hands layers the padding for them.
  const viewport=require('../.test-build/app/ui/viewport.js');
  const edges={top:'border',right:'offscreen',bottom:'offscreen',left:'border'};
  sized.setBaseSize(viewport.viewportWith({width:100,height:90},edges));
  assert.deepEqual(plain(sized.getBaseSize()),{width:100,height:90,edges,padding:{top:8,right:0,bottom:0,left:8}});
});
