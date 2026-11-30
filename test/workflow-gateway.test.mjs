import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Builder } from 'xml2js'
import { attrs, buildWorkflowGraph, parseWorkflowGraph, readDocument, children } from '../dist/workflow-graph.js'
import { gatewayXml } from '../dist/workflow-gateway-graph.js'
import { createWorkflowGateway } from '../dist/workflow-gateway.js'

const app = { id:'101',name:'Expense',mode:0,editControl:{flowConfig:true} }
const steps = ['19','20','21','22'].map(id => ({id,stepType:'normal',applicationId:app.id,name:'Step '+id,formId:'5'}))
const straight = picked => buildWorkflowGraph(app,picked,['start',...picked.map(s => s.id)].map((from,i) => ({from,to:picked[i]?.id ?? 'end'}))).content
const initial = straight(steps)
const input = {applicationId:'101',stepId:'19',expectedArrangement:parseWorkflowGraph(initial).version,branches:[
  {stepIds:['20'],rule:{fieldId:'555',operator:'gt',value:5000}},
  {stepIds:['21'],otherwise:true},
]}
const ids = ['9007199254741001','9007199254741002']
const arms = ids.map((conditionId,i) => ({conditionId,stepIds:input.branches[i].stepIds,expression:i?'(number555<=5000)':'(number555>5000)'}))
for (const kind of ['exclusive','inclusive']) {
  test('builds a web-compatible '+kind+' gateway from a straight or partially arranged application', () => {
    for (const original of [initial,straight([steps[0],steps[3]]),straight([steps[0],steps[2],steps[3]])]) {
      const xml = gatewayXml(original,'19',kind,arms,steps)
      const graph = parseWorkflowGraph(xml), merge = kind + 'Gateway19', split = kind+'Gateway_userTask19'
      assert.deepEqual(graph.conditionIds,ids)
      assert.equal(graph.nodes.length,4)
      const edge = (from,to) => assert.ok(graph.edges.some(e => e.from === from && e.to === to),from+'->'+to)
      edge('startEvent1','userTask19');edge('userTask19',split);edge(split,merge);edge(merge,'parallelGateway_'+merge);edge('parallelGateway_'+merge,'userTask22')
      for (const [i,id] of ids.entries()) {
        const left = 'parallelGateway_19_'+id+'_left',right = 'parallelGateway_19_'+id+'_right',step = 'userTask'+input.branches[i].stepIds[0]
        edge(split,left);edge(left,step);edge(step,right);edge(right,merge)
        assert.ok(graph.connections.some(e => e.from===left && e.to===step.slice(8) && e.conditionId===id && e.editable))
      }
      assert.match(xml,/\$\{\(number555&gt;5000\)\}|\$\{\(number555>5000\)\}/)
      assert.match(xml,/number555&lt;=5000/)
      assert.match(xml,/g6:isBranchTask="true"/)
      assert.match(xml,new RegExp('default="'+split+'-'+merge+'"'))
    }
  })
}
function harness() {
  const options = [{id:'91',name:'Mileage',value:'1'},{id:'92',name:'Travel',value:'2'},{id:'93',name:'Other',value:'3'}]
  const makeRow = (id,i) => ({id,stepFieldList:[
    {id:String(50+i),type:2,stepInfoId:'19',fieldId:'555',stepConditionId:id,value:null},
    {id:String(60+i),type:3,stepInfoId:'19',fieldId:'556',stepConditionId:id,value:null},
    {id:String(70+i),type:4,stepInfoId:'19',fieldId:'557',stepConditionId:id,value:null},
  ]})
  const data = { xml:initial, creates:0, writes:[], rows:[], project:true, failUpdate:false,failSaveAfter:false,allow:true }
  const r = {session:{accessToken:'test-session',identity:{userId:'7',teamId:'8'}},ctx:{environment:'production',profile:'fixture'},resources:{},flow:{usageProject:true},
    existing:async (cmd,{projectId}) => {
      assert.equal(cmd,'project workflow configuration inspect');assert.equal(projectId,'678')
      return {application:{...app,editControl:{flowConfig:data.allow}},forms:[{id:'5',fields:[{id:'555',type:2,isRequired:true},{id:'556',type:3,selector:options},{id:'557',type:4,selector:options}]}],steps}
    },
    call:async (method,path,params) => {
      if (path.endsWith('/init')) return {data:{stepInfoAdjustXml:data.xml,stepInfoConditionList:parseWorkflowGraph(data.xml).conditionIds.map(id=>({id,stepInfoId:'19'}))}}
      if (path.endsWith('/listener/list')) return {data:[]}
      if (path.endsWith('/default')) {
        assert.equal(method,'POST');assert.deepEqual(params.body,{stepInfoId:'19',branchType:'exclusive'});data.creates++
        data.rows=ids.map(makeRow)
        return {data:data.rows}
      }
      if (path.endsWith('/step/branch') && method==='POST') {
        assert.deepEqual(params.body,{stepInfoId:'19'})
        const row=makeRow(String(700+data.rows.length),data.rows.length)
        data.rows.push(row)
        return {data:row}
      }
      if (path.endsWith('/branch/list')) return {data:[...data.rows].reverse()}
      if (path.endsWith('/branch/item')) {
        if (data.failUpdate && params.body.id==='51') throw Error('simulated disconnect')
        data.writes.push(params.body.id)
        const field=data.rows.flatMap(condition => condition.stepFieldList).find(field=> field.id===params.body.id)
        Object.assign(field,params.body);return {data:field}
      }
      if (path.endsWith('/with-actions')) {
        assert.deepEqual([...params.body.conditionIds].sort(),data.rows.map(row=>row.id).sort())
        assert.deepEqual(params.body.stepInfoListenerVOList,[])
        const graph = readDocument(params.body.content)
        for (const flow of children(graph.process,'sequenceFlow')) {
          const expression=flow.conditionExpression?.[0]
          const choice=expression && /^\$\{\((options|dropDownMenu)([0-9]+)\.contains\((\[.*\])\)\)\}$/.exec(expression._)
          if (choice) expression._='${('+JSON.parse(choice[3]).map(value=>(choice[1]==='options'?'newOptions':'newDropDownMenu')+choice[2]+'.contains('+JSON.stringify(value)+')').join('||')+')}'
        }
        data.xml=new Builder({renderOpts:{pretty:false}}).buildObject(graph.xml)
        if(data.failSaveAfter) throw Error('acknowledgement lost')
        return {data:{}}
      }
      assert.fail(path)
    }}
  return {data,r,run:extra => createWorkflowGateway(r,{...input,projectId:'678',...extra})}
}
test('persists numeric rules including the boundary complement, reads them back, and rejects bad inputs before provisioning',async()=>{
  const f=harness()
  await assert.rejects(f.run({expectedArrangement:'outdated'}),{code:'CONTEXT_CONFLICT'})
  await assert.rejects(f.run({stepId:'20'}),{code:'INVALID_INPUT'})
  f.data.allow=false;await assert.rejects(f.run({}),{code:'FORBIDDEN'});f.data.allow=true
  assert.equal(f.data.creates,0)
  const output=await f.run({})
  assert.equal(output.verified,true);assert.equal(output.projectId,'678');assert.deepEqual(output.branches.map(x=>x.rule.operator),['gt','lte'])
  assert.deepEqual(f.data.writes,['50','51']);assert.equal(f.data.creates,1)
})
test('keeps allocated branches on failure, rejects a forged recovery receipt, resumes only missing work',async()=>{
  const f=harness();f.data.failUpdate=true
  await assert.rejects(f.run({}),/disconnect/);const resumeToken=f.r.resources.resumeToken
  await assert.rejects(f.run({resumeToken:resumeToken.replace(/^9/,'8')}),{code:'INVALID_INPUT'})
  f.data.failUpdate=false;f.data.failSaveAfter=true
  await assert.rejects(f.run({resumeToken}),/acknowledgement lost/)
  assert.equal((await f.run({resumeToken})).verified,true)
  assert.equal(f.data.creates,1);assert.deepEqual(f.data.writes,['50','51'])
})

test('allocates further branches and uses field-bound option IDs or labels, with an empty direct route',async()=>{
  const f=harness(), choice=(fieldId,options)=>({fieldId,operator:'anyOf',options})
  await assert.rejects(f.run({branches:[{stepIds:[],rule:choice('556',['missing'])},{stepIds:['20'],rule:choice('556',['93'])}]}),{code:'INVALID_INPUT'})
  assert.equal(f.data.creates,0)
  const output=await f.run({branches:[{stepIds:['20'],rule:choice('556',['Travel','91'])},
    {stepIds:['21'],rule:choice('557',['93'])},{stepIds:[],rule:{fieldId:'555',operator:'gt',value:100}}]})
  assert.deepEqual(output.branches.map(branch=>branch.conditionId),[...ids,'702'])
  assert.deepEqual(output.branches[0].rule,{fieldId:'556',operator:'anyOf',options:['2','1'],fieldType:'Selector'})
  assert.deepEqual(output.branches[1].rule,{fieldId:'557',operator:'anyOf',options:['3'],fieldType:'Menu'})
  assert.equal(f.data.rows[0].stepFieldList[1].value,'2,1')
  assert.equal(f.data.rows[1].stepFieldList[2].value,'3')
  const graph=parseWorkflowGraph(f.data.xml)
  assert.ok(graph.edges.some(edge=>edge.from==='parallelGateway_19_702_left' && edge.to==='parallelGateway_19_702_right'))
})

test('resuming independently checks that unmatched conditions still go directly to the join', async () => {
  const f = harness()
  f.data.failSaveAfter = true
  await assert.rejects(f.run({}), /acknowledgement lost/)
  const graph = readDocument(f.data.xml)
  const gateway = children(graph.process, 'exclusiveGateway').find(node => attrs(node).default)
  attrs(gateway).default = 'missing-default-route'
  f.data.xml = new Builder().buildObject(graph.xml)
  await assert.rejects(f.run({resumeToken: f.r.resources.resumeToken}), { code: 'BUSINESS_ASSERTION_FAILED' })
  assert.equal(f.data.creates, 1)
})

test('compares the deployed graph when equivalent namespace declarations are hoisted', () => {
  const uri='http://bpmn.io/schema/bpmn/g6/1.0'
  const graph=gatewayXml(initial,'19','exclusive',arms,steps)
  const duplicates=graph.replaceAll(' g6:branchTaskConditionId=', ' xmlns:g6="'+uri+'" g6:branchTaskConditionId=')
  assert.equal(parseWorkflowGraph(duplicates).signature,parseWorkflowGraph(graph).signature)
  assert.notEqual(parseWorkflowGraph(duplicates.replace(' xmlns:g6="'+uri+'" g6:branchTaskConditionId=', ' xmlns:g6="urn:other" g6:branchTaskConditionId=')).signature,parseWorkflowGraph(graph).signature)
})
