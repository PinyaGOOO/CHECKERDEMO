import test from "node:test";
import assert from "node:assert/strict";
import {prepare} from "../deploy/qga-devices.mjs";

function fixture(initial) {
  const calls=[];
  const vm=Object.fromEntries(Object.entries(initial).map(([id,v])=>[id,{running:true,active:"",desired:"",...v}]));
  return {calls, vm, options: {guests:Object.keys(vm).join(" "), channel: async id=>!!vm[id].socket,
    qm: async (...args)=>{
      const [op,id,...tail]=args, v=vm[id]; calls.push(args);
      if (!v) throw Error("VM outside fixture");
      if (op==="status") return "status: "+(v.running?"running":"stopped");
      if (op==="config") {
        const live=tail.includes("--current"), agent=live?v.active:v.desired;
        return "name: lab-"+id+"\n"+(agent?"agent: "+agent+"\n":"")+(live?"":(v.otherPending||""));
      }
      if(op==="set") { assert.equal(tail[0],"--agent"); v.desired=tail[1]; return ""; }
      if(op==="shutdown") {
        assert.deepEqual(tail,["--timeout","120","--forceStop","0"]); assert.ok(v.running);
        if(v.refuse)throw Error("ACPI timeout");
        v.running=false;return "";
      }
      if(op==="start") {assert.equal(v.running,false);v.running=true;v.active=v.desired;v.socket=true;return "";}
      throw Error("Unexpected qm action "+op);
    }
  }};
}
const writes = f=>f.calls.filter(([op])=>!["status","config"].includes(op));

test("pending agent is not a running channel, no implicit power operations",async ()=>{
  const f=fixture({104:{desired:"enabled=1"}});
  await assert.rejects(prepare(f.options), /QGA_RESTART_VMIDS/);
  assert.deepEqual(writes(f),[]);
});
test("config enable preserves options, stopped guests stay untouched",async ()=>{
  const f=fixture({100:{running:false},105:{active:"0,type=virtio,freeze-fs-on-backup=0",desired:"0,type=virtio,freeze-fs-on-backup=0"}});
  await assert.rejects(prepare(f.options),/105/);
  assert.deepEqual(writes(f),[["set","105","--agent","enabled=1,type=virtio,freeze-fs-on-backup=0"]]);
  assert.deepEqual(f.calls.filter(([,id])=>id==="100"),[["status","100"]]);
});
test("reject non-Linux targets and mismatched approvals before contacting qm",async ()=>{
  for(const [guests, approved] of [["101",""],["100 103",""],["104","105"],["",""],["100 100","100"]]){
    const f=fixture({104:{}});
    await assert.rejects(prepare({...f.options,guests,approved}));assert.deepEqual(f.calls,[]);
  }
});
test("unrelated pending changes prevent config and restart across the batch",async ()=>{
  const f=fixture({104:{},105:{desired:"enabled=1",otherPending:"cores: 4\n"}});
  await assert.rejects(prepare({...f.options,approved:"104 105"}),/105.*pending/);
  assert.deepEqual(writes(f),[]);
});
test("requires explicit consent for every needed restart; never forces shutdown",async ()=>{
  const f=fixture({104:{desired:"enabled=1"},106:{desired:"enabled=1"}});
  await assert.rejects(prepare({...f.options,approved:"104"}),/106/);
  assert.deepEqual(writes(f),[]);
  const fault=fixture({104:{desired:"1",refuse:true}});
  await assert.rejects(prepare({...fault.options,approved:"104"}),/timeout/);
  assert.deepEqual(writes(fault),[["shutdown","104","--timeout","120","--forceStop","0"]]);
});
test("only previously running guests which need the device restart; repeat is read only",async ()=>{
  const f=fixture({100:{running:false},104:{active:"enabled=1",desired:"enabled=1",socket:true},106:{desired:"1"}});
  assert.deepEqual(await prepare({...f.options,approved:"100 104 106"}),["104","106"]);
  assert.deepEqual(writes(f),[["shutdown","106","--timeout","120","--forceStop","0"],["start","106"]]);
  f.calls.length=0;assert.deepEqual(await prepare(f.options),["104","106"]);assert.deepEqual(writes(f),[]);
});
test("a missing QEMU socket matters even if both configurations say enabled",async ()=>{
  const f=fixture({104:{active:"enabled=1",desired:"enabled=1",socket:false}});
  await assert.rejects(prepare(f.options),/QGA_RESTART_VMIDS/);assert.deepEqual(writes(f),[]);
});
