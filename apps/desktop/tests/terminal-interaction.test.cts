import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installSelection, isImeSwitchKey, installActivity, createInteractionLimiter, type ActivityElement, type KeyGesture, type PointerGesture, type SelectableTerminal } from '../terminal/terminal-interaction.cjs';
import { applySessionEvent } from '../terminal/session-events.cjs';
import type { Session } from '@slack-terminal/runtime/types';
import { FakeTimer } from './helpers/typed-loaders-a.cjs';
// installActivity's ActivityElement takes key-gesture listeners; happy-dom elements take DOM-event
// listeners. This adapter forwards registrations to the real element, handing keyboard events through
// unchanged (other gesture listeners ignore their argument) and preserving add/remove pairing.
type GestureListener=(event:KeyGesture)=>void;
function activityTarget<E>(element:{addEventListener(type:string,listener:(event:E)=>void,options?:{passive:boolean}):void;removeEventListener(type:string,listener:(event:E)=>void):void},toGesture:(event:E)=>KeyGesture):ActivityElement{
 const forwarded=new Map<string,Map<GestureListener,(event:E)=>void>>();
 return {
  addEventListener(type,listener,options){const byType=forwarded.get(type)??new Map<GestureListener,(event:E)=>void>();forwarded.set(type,byType);const forward=(event:E)=>listener(toGesture(event));byType.set(listener,forward);element.addEventListener(type,forward,options);},
  removeEventListener(type,listener){const forward=forwarded.get(type)?.get(listener);if(forward){forwarded.get(type)?.delete(listener);element.removeEventListener(type,forward);}},
 };
}
const noKey:KeyGesture={metaKey:false,ctrlKey:false,key:''};
type SelectionService=NonNullable<NonNullable<SelectableTerminal['_core']>['_selectionService']>;
test('selection adapter allows plain drag in mouse mode while retaining copy and Ctrl-C distinction',()=>{
 const original=(event:PointerGesture)=>'shiftKey' in event&&event.shiftKey===true;
 const service:SelectionService={shouldForceSelection:original};let handler:((event:KeyGesture)=>boolean)|undefined,selected=true;
 const terminal={_core:{_selectionService:service},hasSelection:()=>selected,attachCustomKeyEventHandler:(fn:(event:KeyGesture)=>boolean)=>{handler=fn;}};
 const subscription=installSelection(terminal);
 const force=(event:PointerGesture&{shiftKey:boolean})=>{const fn=service.shouldForceSelection;if(!fn)throw Error('selection service lost shouldForceSelection');return fn.call(service,event);};
 const press=(event:KeyGesture)=>{if(!handler)throw Error('key handler was not attached');return handler(event);};
 assert.equal(force({button:0,shiftKey:false}),true);
 assert.equal(force({button:2,shiftKey:false}),false);
 assert.equal(press({metaKey:true,ctrlKey:false,key:'c'}),false);
 selected=false;assert.equal(press({metaKey:false,ctrlKey:true,key:'c'}),true);
 subscription.dispose();assert.equal(service.shouldForceSelection,original);
});
test('explicit scroll/selection/copy notify interaction; background repaint does not',async t=>{
 const {Window}=await import('happy-dom');const w=new Window();t.after(()=>w.happyDOM.close());
 const element=w.document.createElement('div');let selected='',selectionChanged:(()=>void)|null|undefined;let calls=0;
 const terminal={getSelection:()=>selected,onSelectionChange(fn:()=>void){selectionChanged=fn;return {dispose(){selectionChanged=null;}};}};
 const subscription=installActivity(terminal,activityTarget(element,event=>event instanceof w.KeyboardEvent?event:noKey),()=>calls++);
 assert.equal(calls,0);assert.equal(selectionChanged,undefined);
 element.dispatchEvent(new w.WheelEvent('wheel'));assert.equal(calls,1);
 selected='text';element.dispatchEvent(new w.PointerEvent('pointerdown'));element.dispatchEvent(new w.Event('copy'));assert.equal(calls,3);
 element.dispatchEvent(new w.KeyboardEvent('keydown',{key:'c',metaKey:true}));assert.equal(calls,4);
 subscription.dispose();element.dispatchEvent(new w.WheelEvent('wheel'));assert.equal(calls,4);assert.equal(selectionChanged,undefined);
});
test('removed event removes the matching UI generation without retaining its pane',()=>{
 // Full Session records; applySessionEvent only matches on id/generation.
 const session=(id:string,generation:string):Session=>({id,generation,title:'',cwd:'/',state:'running',exitCode:null,controller:null,cols:80,rows:24,sequence:0});
 const a=session('a','first'),b=session('b','second');
 const sessions=[a,b];assert.deepEqual(applySessionEvent(sessions,{type:'removed',sessionId:'a',generation:'stale',reason:'idle'}),sessions);
 assert.deepEqual(applySessionEvent(sessions,{type:'removed',sessionId:'a',generation:'first',reason:'idle'}),[b]);
 assert.deepEqual(applySessionEvent([b],{type:'session',session:{...b,title:'updated'}}),[{...b,title:'updated'}]);
});
test('pane limiter coalesces100wheel/pointer/copy/button gestures, follows real activity and disposes trailing work',async t=>{
 const {Window}=await import('happy-dom'),w=new Window();t.after(()=>w.happyDOM.close());let now=0,next=0;const timers=new Map<FakeTimer,{fn:()=>void;at:number}>(),calls:number[]=[];
 const limiter=createInteractionLimiter(()=>calls.push(now),{now:()=>now,setTimeout:(fn,ms)=>{const handle=new FakeTimer(++next);timers.set(handle,{fn,at:now+ms});return handle;},clearTimeout:id=>{if(id instanceof FakeTimer)timers.delete(id);}});
 const element=w.document.createElement('div'),activity=installActivity({getSelection:()=> 'selected'},activityTarget(element,event=>event instanceof w.KeyboardEvent?event:noKey),limiter.notify);
 for(let i=0;i<100;i++)element.dispatchEvent(new w.WheelEvent('wheel'));
 element.dispatchEvent(new w.PointerEvent('pointerdown'));element.dispatchEvent(new w.Event('copy'));limiter.notify();
 assert.deepEqual(calls,[0]);assert.equal(timers.size,1);
 now=5000;for(const [id,timer] of timers){timers.delete(id);timer.fn();}
 assert.deepEqual(calls,[0,5000]);assert.equal(timers.size,0,'no periodic keepalive');
 now=10000;assert.equal(calls.length,2,'elapsed time/output alone never notifies');limiter.notify();assert.deepEqual(calls,[0,5000,10000]);
 now=10001;limiter.notify();assert.equal(timers.size,1);activity.dispose();limiter.dispose();assert.equal(timers.size,0);limiter.notify();assert.equal(calls.length,3);
});
test('IME switch keys bypass xterm and reach the OS input source switch',()=>{
 const service={shouldForceSelection:(_event:PointerGesture)=>false};let handler:((event:KeyGesture)=>boolean)|undefined;
 installSelection({_core:{_selectionService:service},hasSelection:()=>false,attachCustomKeyEventHandler:(fn:(event:KeyGesture)=>boolean)=>{handler=fn;}});
 const press=(event:KeyGesture)=>{if(!handler)throw Error('key handler was not attached');return handler(event);};
 assert.equal(press({ctrlKey:true,metaKey:false,key:' ',code:'Space'}),false);
 assert.equal(press({ctrlKey:true,metaKey:false,shiftKey:true,key:' ',code:'Space'}),false);
 assert.equal(press({ctrlKey:true,metaKey:false,key:'c',code:'KeyC'}),true);
 assert.equal(press({ctrlKey:false,metaKey:false,key:'a',code:'KeyA'}),true);
 assert.equal(press({ctrlKey:false,metaKey:false,key:' ',code:'Space'}),true);
 assert.equal(isImeSwitchKey({ctrlKey:true,metaKey:false,altKey:true,key:' ',code:'Space'}),false);
});
