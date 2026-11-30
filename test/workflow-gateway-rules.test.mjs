import assert from 'node:assert/strict'
import {test} from 'node:test'
import {branchRules,fieldUpdate,ruleExpression,sameRule} from '../dist/workflow-gateway-rules.js'
import {buildWorkflowGraph,parseWorkflowGraph} from '../dist/workflow-graph.js'
import {createWorkflowGateway} from '../dist/workflow-gateway.js'

const steps = ['10','20','30','40'].map(id => ({id,name:'Step '+id,stepType:'normal',formId:id,applicationId:'501'}))
const options = [{name:'Trip',value:'T',id:'311'}]
const forms = [{id:'10',fields:[{id:'110',name:'Amount',type:2}]},{id:'20',fields:[{id:'220',type:3,selector:options}]}]
const ctx = {stepId:'20',steps,forms,upstream:['10','20'],people:{users:[{id:'77'}],departments:[{id:'81'}],groups:[{id:'82'}]}}
const nonmatch = {stepIds:[],rule:{fieldId:'220',operator:'anyOf',options:['Trip']}}
const branch = rules => branchRules({branches:[{stepIds:['30'],match:'any',rules},nonmatch]},ctx)[0]
test('compound gateway validates source, actor scopes and cross-step references', () => {
  const rule = {sourceStepId:'10',fieldId:'110',operator:'between',value:[0,5000]}
  const subject = {subject:'creator',userIds:['77'],departmentIds:['81'],groupIds:['82']}
  const arm = branch([rule,subject])
  assert.equal(arm.match,'any')
  assert.deepEqual(fieldUpdate(arm.rules[0]),{rule:5,value:'0~5000'})
  assert.equal(ruleExpression(arm.rules[0],true),'((number110_10>=0)&&(number110_10<=5000))')
  const row = {value:'17',users:[{id:'77'}],deptIds:'441',departments:[{id:'81'}],groupIds:'442',groups:[{id:'82'}]}
  assert.equal(sameRule(row,arm.rules[1]),true)
  assert.equal(ruleExpression(arm.rules[1],true,row),'(creatorId=="17"||creatorDept.contains("441")||creatorGroup.contains("442"))')
  assert.equal(sameRule({...row,users:[{id:'17'}]},arm.rules[1]),false)
  for (const rules of [[rule,rule],[{...rule,sourceStepId:'40'}],[{...rule,value:[5,3]}],[{subject:'executor',departmentIds:['123']}],[{...subject,sourceStepId:'10'}]]) {
    assert.throws(()=>branch(rules),{code:'INVALID_INPUT'})
  }
})

test('persists any/all modes and foreign-step bindings, resumes after acknowledged-by-server inserts, verifies executable predicates',async()=>{
  const application = {id:'501',mode:0,name:'Sample',editControl:{flowConfig:true}}
  let xml = buildWorkflowGraph(application,steps,[{from:'start',to:'10'},{from:'10',to:'20'},{from:'20',to:'30'},{from:'30',to:'40'},{from:'40',to:'end'}]).content
  const amount = {sourceStepId:'10',fieldId:'110',operator:'gt',value:5000}
  const pick = {fieldId:'220',operator:'anyOf',options:['Trip']}
  const input = {applicationId:'501',stepId:'20',expectedArrangement:parseWorkflowGraph(xml).version,branches:[
    {stepIds:['30'],match:'any',rules:[amount,pick]}, {stepIds:['40'],match:'all',rules:[pick,{...amount,operator:'lte'}]}]}
  const rows = new Map(), calls = []
  let lost = true
  const makeRow = id => ({id,stepInfoId:'20',conditionType:'all',stepFieldList:[{stepInfoId:'20',stepConditionId:id,id:id+'1',fieldId:'220',type:3}]})
  const r = {ctx:{environment:'production',profile:'qa'},session:{accessToken:'fixture',identity:{teamId:'81',userId:'77'}},resources:{},flow:{},
    existing:async()=>({application,steps,forms}),
    call:async(method,path,{body})=>{
      if (path.endsWith('/init')) return {data:{stepInfoAdjustXml:xml,stepInfoConditionList:parseWorkflowGraph(xml).conditionIds.map(id=>({id,stepInfoId:'20'}))}}
      if (path.endsWith('/listener/list')) return {data:[]}
      if (path.endsWith('/branch/default')) {
        calls.push('allocate'); for(const id of ['1000','1001']) rows.set(id,makeRow(id))
        return {data:[...rows.values()]}
      }
      if(path.endsWith('/branch/list')) return {data:structuredClone(body.idList.map(id=>rows.get(id)))}
      if(method==='PUT' && path.endsWith('/step/branch')) {
        calls.push('mode');rows.get(body.id).conditionType=body.conditionType;return {}
      }
      if(path.endsWith('/save/other/step/field')) {
        const row = rows.get(body.stepConditionId)
        assert.equal(body.originStepInfoId,'10')
        assert.equal(body.fieldId,'110');assert.equal(body.name,'Amount')
        assert.equal(row.stepFieldList.length,1,'cross-step row must never be duplicated')
        calls.push('insert');const item={id:row.id+'2',...body};row.stepFieldList.push(item)
        if(lost){lost=false;throw Error('response lost')}
        return {data:{...item}}
      }
      if (path.endsWith('/branch/item')) {
        const item = [...rows.values()].flatMap(x=>x.stepFieldList).find(f=>f.id===body.id)
        Object.assign(item,body)
        return {data:item}
      }
      if(path.endsWith('/with-actions')) {
        calls.push('deploy');xml=body.content
        const flow = (id,operator,join)=>'${(newOptions220.contains("T"))'+join+'((number110_10'+operator+'5000))}'
        assert.ok(xml.includes(flow('1000','&gt;','||')) || xml.includes(flow('1000','>','||')))
        assert.ok(xml.includes(flow('1001','&lt;=','&amp;&amp;')))
        return {data:{}}
      }
      assert.fail(path)
    }}
  await assert.rejects(createWorkflowGateway(r,input),/response lost/)
  assert.ok(r.resources.resumeToken)
  const out=await createWorkflowGateway(r,{...input,resumeToken:r.resources.resumeToken})
  assert.equal(out.verified,true)
  assert.deepEqual(out.branches.map(({match})=>match),['any','all'])
  assert.deepEqual(calls,['allocate','mode','insert','insert','deploy'])
})
