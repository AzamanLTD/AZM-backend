const journal = require('../services/businessOS/repairJournal');
const { TransitOpsService } = require('../services/businessOS/transitOpsService');

const quote = { action:'QUOTE', workshop:'Workshop', amountGhs:'120.5' };
function setup(){
    const record = { id:'m',businessProfileId:'b',businessProfile:{userId:1},journalVersion:0,status:'SCHEDULED',repairEvents:[] };
    const db = {
        vehicleMaintenance:{
            findFirst: async ({where}) => where.businessProfileId === 'b' && where.id === 'm' ? record : null,
            updateMany: async ({where,data}) => {
                if(where.journalVersion!==record.journalVersion || record.status===where.status.not) return {count:0};
                Object.assign(record,data,{journalVersion:record.journalVersion+1});
                return {count:1};
            },
        },
        vehicleRepairEvent:{create:async ({data})=>record.repairEvents.push(data)},
        $transaction: async fn=>fn(db),
    };
    return {db,record,run:(command,id=2,businessId='b')=>journal(db,{recordId:'m',businessId,user:{id,username:'staff'+id},command})};
}
test('owner decides the current quote, cost is recorded separately and only on completion',async()=>{
    const {run,record}=setup();
    const first=await run({...quote,version:0,actorId:1});
    expect(first.events[0]).toMatchObject({actor:'staff2',amountGhs:'120.50'});
    expect(first.events[0]).not.toHaveProperty('actorId');
    expect(first.actualGhs).toBeNull();
    await expect(run({action:'APPROVE',owner:true,version:1})).rejects.toMatchObject({statusCode:403});
    await expect(run({action:'COMPLETE',version:1,amountGhs:'90'})).rejects.toMatchObject({statusCode:409});
    await run({action:'DECLINE',version:1},1);
    await run({...quote,version:2,amountGhs:'105'});
    await expect(run({action:'APPROVE',version:1},1)).rejects.toMatchObject({statusCode:409});
    await run({action:'APPROVE',version:3},1);
    expect(record.costGhs).toBeUndefined();
    const done=await run({action:'COMPLETE',amountGhs:'103',version:4});
    expect(done.actualGhs).toBe('103.00');
    expect(done.events).toHaveLength(5);
    await expect(run({...quote,version:5})).rejects.toMatchObject({statusCode:409});
});
test.each(['-1','0','1.234','1e7','10000001',''])('rejects invalid quote %s',async amountGhs=>{
    const {run,record}=setup();
    await expect(run({...quote,version:0,amountGhs})).rejects.toThrow();
    expect(record.journalVersion).toBe(0);
});
test('reads are scoped and no-cost completion is explicit',async()=>{
    const {run}=setup();
    await expect(run(null,1,'other')).rejects.toMatchObject({statusCode:404});
    expect((await run(null)).actualGhs).toBeNull();
    expect((await run({action:'COMPLETE',amountGhs:'0',version:0})).actualGhs).toBe('0.00');
});
test('a racing update is refused',async()=>{
    const {run,db}=setup();
    db.vehicleMaintenance.updateMany=async()=>({count:0});
    await expect(run({...quote,version:0})).rejects.toMatchObject({statusCode:409});
});
test('the legacy action cannot close a quoted record',async()=>{
    const {db}=setup();
    db.vehicleMaintenance.update=jest.fn(async()=>{throw Object.assign(new Error(),{code:'P2025'});});
    const svc=new TransitOpsService(db);
    await expect(svc.updateMaintenanceStatus('m',{status:'COMPLETED'},'b')).rejects.toMatchObject({statusCode:409});
    expect(db.vehicleMaintenance.update.mock.calls[0][0].where).toEqual({id:'m',businessProfileId:'b',journalVersion:0});
});
test('a corrected receipt shows who, when and why, and changes no decision, cost or version',async()=>{
    const {run,record}=setup();
    await run({...quote,version:0});
    await run({action:'APPROVE',version:1},1);
    const before=await run(null);
    expect(before.events[0]).toMatchObject({hasReceipt:false,receiptVersion:null,receiptCorrections:[]});
    record.repairEvents[0].receipt={corrections:[]};
    expect((await run(null)).events[0]).toMatchObject({hasReceipt:true,receiptVersion:1});
    const correction={version:2,actor:'staff1',at:new Date(),reason:'Wrong bus'};
    record.repairEvents[0].receipt={corrections:[correction]};
    const after=await run(null);
    expect(after.events[0]).toMatchObject({hasReceipt:true,receiptVersion:2,receiptCorrections:[correction]});
    const plain=({events,...rest})=>({...rest,events:events.map(({hasReceipt,receiptVersion,receiptCorrections,...e})=>e)});
    expect(plain(after)).toEqual(plain(before));
});
