import test from 'node:test'
import assert from 'node:assert/strict'
import { buildWorkflowGraph, graphActionSources, parseWorkflowGraph, prepareArrangement, preserveNotificationContent } from '../dist/workflow-graph.js'
import { newActionAttributes, validateActionEditInputs } from '../dist/workflow-action-edits.js'

const app = {id:'901', name:'验收', mode:0}
const steps = ['51','52','53','54','55'].map(id => ({id, name:id}))
const chain = ['start', ...steps.map(s => s.id), 'end']
const links = chain.slice(1).map((to,i) => ({ from: chain[i], to }))
const graph = { stepInfoAdjustXml: buildWorkflowGraph(app, steps, links).content }
const choices = {
  members:[{id:'71'}], roles:[{id:'processInfoCreator', type:'system'}], notificationRoles:[{id:'61'}],
  datasheetLinks:[{stepId:'51', fieldId:'10002', formId:'789', datasheetId:'dstFixture'}],
  targetFields:[{id:'fldText', type:3, writable:true, operators:['is']}, {id:'fldMany',type:8,attr:{optionList:[{id:'optA',name:'A'},{id:'optB',name:'B'}]},writable:true,operators:['is','remove','isEmpty']},{id:'fldCheck',type:10,writable:true,operators:['is','isEmpty']}],
  sourceFields:[{id:'123',name:'流程文本',type:1}]
}
const edit = (type, from, to, config) => ({op:'add',type,from,to,config})
const notify = {title:'通知', content:'请核对',roleIds:['61']}
const message = {senderType:'user',title:'签收',content:'已登记',userIds:['71']}
const launch = {applicationId:'902', name:'下游实例',roles:[{id:'processInfoCreator'}]}
const data = {stepId:'51',fieldId:'10002',changes:[{fieldId:'fldText',operator:'is',sourceFieldId:'123'},{fieldId:'fldMany',operator:'remove',value:['optA','optB']}]}
function prepare(edits, current=graph) {
  const input = {applicationId:'901',expectedArrangement:parseWorkflowGraph(current.stepInfoAdjustXml).version,actionEdits:edits}
  validateActionEditInputs(edits)
  const attrs = []
  for (const {index,edit,upstream} of graphActionSources(input, current, app, steps)) attrs[index]=newActionAttributes(edit, choices, upstream)
  return prepareArrangement(input,current,app,steps,'71',attrs)
}

test('new notification, personal message, workflow launch and linked record changes compile their application and diagram definitions together',()=>{
  const result = prepare([edit('notify-flow','51','52',notify),edit('send-message','52','53',message),edit('start-flow','53','54',launch),edit('data-change','54','55',data)])
  const [n,m,p,d]=result.body.stepInfoListenerVOList
  assert.deepEqual([n.type,n.noticeContent,n.roleIds,n.startNodeId,n.endNodeId],['noticeProcessListener','请核对','61','51','52'])
  assert.deepEqual([m.type,m.sendMessageParam.senderUserId,m.sendMessageParam.receiverUserIds,m.sendMessageParam.jumpTarget],['sendMessageListener','71','71','process'])
  assert.deepEqual(p.processInfoStartParam,{flowApplicationId:'902',processInfoName:'下游实例',userIds:'',processInfoCreatorRoles:[{id:'processInfoCreator',type:'system'}]})
  assert.deepEqual(d.datasheetEditParam,{stepId:'51',fieldId:'10002',filter:{conjunction:'and',conditions:[
    {fieldId:'fldText',fieldType:3,operator:'is',useFieldValue:true,fieldValueId:'123'},
    {fieldId:'fldMany',fieldType:8,operator:'remove',useFieldValue:false,value:'optA,optB'}
  ]}})
  assert.equal(parseWorkflowGraph(result.body.content).actions.length,4)
  assert.match(result.body.content,/g6:formId="789"/)
  const info=JSON.stringify(parseWorkflowGraph(result.body.content))
  for(const privateValue of ['已登记','请核对','下游实例','optA']) assert.ok(!info.includes(privateValue))
})

test('saves a newly selected webhook without printing its address or key, and refuses inconsistent sender selections offline',()=>{
  const config = {senderType:'webhook',title:'机器人',content:'请核对',webhookUrl:'https://example.com/robot?access_token=fixture-only',webhookSecret:'fixture-secret'}
  const result = prepare([edit('send-message','51','52',config)])
  assert.equal(result.body.stepInfoListenerVOList[0].sendMessageParam.receiverWebhookSecret,config.webhookSecret)
  assert.doesNotMatch(JSON.stringify(result.diagram),/fixture-secret|fixture-only|example\.com/)
  assert.throws(()=>validateActionEditInputs([edit('send-message','51','52',{...config,userIds:['71']})]),{code:'INVALID_INPUT'})
  assert.throws(()=>validateActionEditInputs([edit('send-message','51','52',{...config,webhookUrl:'file:///tmp/x'})]),{code:'INVALID_INPUT'})
})

test('action authoring rejects inaccessible users, roles, later steps and fields before saving',()=>{
  assert.throws(()=>prepare([edit('notify-flow','51','52',{content:'hi',userIds:['999']})]),{code:'FORBIDDEN'})
  assert.throws(()=>prepare([edit('send-message','52','53',{...message,userIds:[],roles:[{id:'missing'}]})]),{code:'FORBIDDEN'})
  assert.throws(()=>prepare([edit('data-change','start','51',data)]),{code:'FORBIDDEN'})
  assert.throws(()=>prepare([edit('data-change','52','53',{...data,changes:[{fieldId:'fldText',operator:'is',sourceFieldId:'999'}]})]),{code:'FORBIDDEN'})
  assert.throws(()=>prepare([edit('data-change','52','53',{...data,changes:[{fieldId:'fldMissing',operator:'is',value:'no'}]})]),{code:'FORBIDDEN'})
  assert.throws(()=>prepare([edit('data-change','52','53',{...data,changes:[{fieldId:'fldMany',operator:'remove',value:'missing'}]})]),{code:'INVALID_INPUT'})
  assert.throws(()=>validateActionEditInputs([edit('data-change','52','53',{...data,changes:[{fieldId:'fldText',operator:'is',sourceFieldId:'123',value:'double'}]})]),{code:'INVALID_INPUT'})
})

test('replacing an old notification on the same edge preserves the new text',()=>{
  const first=prepare([edit('notify-flow','51','52',notify)])
  const second=prepare([{op:'remove',nodeId:first.diagram.actions[0].nodeId},edit('notify-flow','51','52',{...notify,content:'新通知'})],{stepInfoAdjustXml:first.body.content})
  preserveNotificationContent(second.retainedListeners,first.body.stepInfoListenerVOList)
  assert.equal(second.body.stepInfoListenerVOList[0].noticeContent,'新通知')
})

test('public graph apply resolves only visible selector entries, with one combined save and secret-free preview', async()=>{
  const {runWorkflow,workflows}=await import('../dist/workflows.js')
  const flow=workflows.workflows.find(f=>f.command==='workflow configuration graph apply')
  const ctx={environment:'production',profile:'fixture'}
  const session={version:1,method:'password',identity:{userId:'71',username:'fixture',teamId:'99'},accessToken:'fixture',expiresAt:Date.now()+60000}
  let xml=graph.stepInfoAdjustXml,listeners=[],writes=0
  const raw=value=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}})
  const success=data=>raw({code:200,data})
  const definedRoles = [{id:'processInfoCreator',name:'发起人',type:'common'}]
  const transport=async(url,req)=>{
    switch(url.pathname){
      case '/task/workflow/application': return success({...app,editControl:{flowConfig:true}})
      case '/task/workflow/step/info/recursive/tree/list': return success(steps)
      case '/task/workflow/step/info/adjust/init': return success({stepInfoAdjustXml:xml})
      case '/task/workflow/step/info/listener/list': return success(listeners)
      case '/task/v1/department/list': return raw([{id:1,name:'团队',type:'top',parentId:null,displayOrder:1,userList:[{id:71,showName:'验收'}],childList:[]}])
      case '/task/v1/workflow/list': return raw({rangeRadio:'all',range:[],rangeDept:[],adminRadio:'all',admin:[]})
      case '/task/workflow/application/selector/identities': return success([{id:61,name:'验收'}])
      case '/task/workflow/application/common/role/list':
        assert.equal(url.searchParams.get('stepInfoIds'),'52,51')
        return success(definedRoles)
      case '/task/workflow/step/info/adjust/save/with-actions': {
        writes++;const body=JSON.parse(req.body);xml=body.content;listeners=body.stepInfoListenerVOList
        return success(null)
      }
      default: assert.fail('Unexpected request '+url.pathname)
    }
  }
  const run=(edits,opts)=>runWorkflow(ctx,flow,{applicationId:'901',expectedArrangement:parseWorkflowGraph(xml).version,actionEdits:edits},session,{transport,approved:true,...opts})
  const configuredMessage=edit('send-message','52','53',{senderType:'webhook',title:'信息',content:'内容',webhookUrl:'https://example.com/robot?access_token=redact-me',webhookSecret:'never-print'})
  const preview=await run([configuredMessage],{dryRun:true,transport:()=>assert.fail('dry run reached service')})
  assert.doesNotMatch(JSON.stringify(preview),/never-print|redact-me/)
  await assert.rejects(run([edit('notify-flow','51','52',{content:'禁止',userIds:['72']})]),error=>error.code==='FORBIDDEN' && error.details.failedStep==='actionContext' && error.details.writeOutcome==='graph-not-submitted')
  assert.equal(writes,0)
  const output=await run([edit('notify-flow','51','52',notify),configuredMessage])
  assert.equal(writes,1)
  assert.equal(listeners.length,2)
  assert.deepEqual(output.result.actions.map(a=>a.type),['notify-flow','send-message'])
  assert.doesNotMatch(JSON.stringify(output),/never-print|redact-me/)
})

test('serializes false using the live table checkbox code, preserving the literal false value',()=>{
  const config={...data,changes:[{fieldId:'fldCheck',operator:'is',value:false}]}
  assert.equal(prepare([edit('data-change','52','53',config)]).body.stepInfoListenerVOList[0].datasheetEditParam.filter.conditions[0].value,'0')
})
