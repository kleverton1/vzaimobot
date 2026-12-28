import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from "node:sqlite"
import {community} from "./community.js"
import {proofs} from "./proofs.js"
test("referral lifecycle, queue, blacklist, Stars and notifications",async t=>{
 const db=new DatabaseSync(":memory:")
 const one=(q,...a)=>db.prepare(q).get(...a),all=(q,...a)=>db.prepare(q).all(...a),run=(q,...a)=>db.prepare(q).run(...a)
 const sent=[],check=(v,m)=>{if(!v)throw Error(m)}
 const ctx={db,one,all,run,transaction:f=>f(),requireThat:check,telegram:async (m,d)=>{sent.push({m,d});return "invoice"}}
 db.exec("CREATE TABLE targeting(campaign,days); CREATE TABLE awards(user,channel,points); CREATE TABLE channels(id,owner); CREATE TABLE onboarding(user); CREATE TABLE campaigns(id INTEGER PRIMARY KEY,owner,channel,qty,paid,closed);CREATE TABLE tickets(id,user,answer)")
 proofs(ctx)
 const s=community(ctx)
 const original=Date.now()
 t.mock.method(Date,"now",()=>original)
 const a=s.join(1);s.join(2,a.code);s.join(3,a.code);s.join(4);s.join(5)
 assert.equal(s.join(4,a.code).inviter,null)
 assert.throws(()=>s.limit(2,{id:5,owner:1}))
 for(const owner of [1,3,4,5]){
  run("INSERT INTO campaigns VALUES(?,?,?,10,0,0)",owner,owner,String(owner))
  run("INSERT INTO holds(user,campaign,channel,target,kind,price,due,status) VALUES(2,?,?,?,'sub',2,?,'paid')",owner,String(owner),String(owner),original+86400000)
 }
 s.referral(2);assert.equal(s.extra(1),0)
 t.mock.method(Date,"now",()=>original+86400001)
 s.referral(2);s.referral(2);assert.equal(s.extra(1),5)
 assert.equal(s.profile(1).refs.rewarded,1)
 assert.equal(s.profile(2).rating.level,1)
 assert.equal(s.leaderboard(2)[0].total,4)
 run("UPDATE people SET notify=1 WHERE user=2")
 run("INSERT INTO awards VALUES(2,'z',1)")
 await s.deliver();await s.deliver()
 assert.equal(sent.filter(x=>x.m==="sendMessage").length,1)
 const moderate=operation=>s.moderate(1,{subject:2,operation,reason:"Test moderation"},s.extra)
 assert.equal(moderate("ban").summary.banned,1)
 assert.throws(()=>s.guard(2));moderate("unban");s.guard(2)
 assert.equal(s.profile(2).blocked,null)
 await assert.rejects(s.invoice(1))
 process.env.STARS_PRICE='5';process.env.STARS_POINTS='10'
 await s.invoice(1)
 const bill={invoice_payload:sent.at(-1).d.payload,currency:"XTR",total_amount:5,telegram_payment_charge_id:"test"}
 await s.payment({pre_checkout_query:{...bill,from:{id:3}}})
 assert.equal(sent.at(-1).d.ok,false)
 await s.payment({pre_checkout_query:{...bill,from:{id:1}}})
 assert.equal(sent.at(-1).d.ok,true)
 const message={from:{id:1},successful_payment:bill}
 await s.payment({message});await s.payment({message});assert.equal(s.extra(1),15)
 await s.payment({message:{from:{id:1},refunded_payment:bill}});assert.equal(s.extra(1),5)
 db.close()
})
