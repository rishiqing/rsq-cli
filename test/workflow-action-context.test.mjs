import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readWorkflowActionChoices } from '../dist/workflow-action-context.js'

const inputs = { applicationId: '100', stepId: '20', fieldId: '30', actionType: 'data-change' }
function reader({ editScope = 'all', hidden = false, serviceStep = '20' } = {}) {
  const queries = []
  const directory = [{ id: 1, name: '公司', type: 'top', childList: [], userList: [{id: 80, showName:'本人'}, {id: 81, showName:'其他成员'}] }]
  return {
    queries,
    async call(method, route) {
      queries.push(route)
      switch (route) {
        case '/task/v1/department/list': return directory
        case '/task/v1/workflow/list': return { rangeRadio: 'part', range: [{id:80}], rangeDept:[] }
        case '/task/workflow/field/datasheetLinkList': return { data:[{id:serviceStep,name:'申请',list:[{id:'30',name:'关联记录',datasheetId:'table',formId:'40'}]}] }
        case '/task/workflow/application/common/role/list': return {data:[{id:'executorLeader',name:'负责人',type:'common',higherId:1,higherList:[{id:1,name:'直属'}]},{id:'other',name:'下游步骤',stepInfoId:'21'}]}
        default: assert.fail(route)
      }
    },
    async existing(cmd, args) {
      if (cmd === 'project workflow form describe') {
        assert.deepEqual(args,{projectId:'10',applicationId:'100',formId:'40'})
        return {id:'40',fields:[{id:30,type:35,name:'关联记录',isHidden:hidden,datasheetLinkVO:{projectId:11,datasheetId:'table',linkContentType:4}},{id:32,name:'隐藏列',type:2,isHidden:true}]}
      }
      assert.equal(cmd,'datasheet describe')
      assert.deepEqual(args,{projectId:'11',datasheetId:'table'})
      return {datasheetId:'table',role:{editRecordScope:editScope,viewRecordScope:'all'},fields:[
        {id:'status',name:'状态',type:7,writable:true,attr:{optionList:[{id:'ok',name:'完成',internal:'omitted'}]}},
        {id:'readOnly',type:2,writable:false},{id:'derived',type:21,writable:true},
      ]}
    },
  }
}

test('action context binds the upstream form and selects only visible members and writable target columns',async()=>{
  const r=reader(), choices=await readWorkflowActionChoices(r,inputs,['20'],'10')
  assert.deepEqual(choices.members,[{id:'80',name:'本人'}])
  assert.deepEqual(choices.targetFields,[{id:'status',name:'状态',type:7,writable:true,operators:['is','isEmpty'],attr:{optionList:[{id:'ok',name:'完成'}]}}])
  assert.deepEqual(choices.sourceFields.map(x=>x.id),['30'])
  assert.ok(!r.queries.some(p=>p.endsWith('/role/list')))
})

test('action context rejects unbound fields and tables with partial row access',async()=>{
  await assert.rejects(readWorkflowActionChoices(reader({serviceStep:'42'}),inputs,['20'],'10'),{code:'CONTEXT_CONFLICT'})
  await assert.rejects(readWorkflowActionChoices(reader({hidden:true}),inputs,['20'],'10'),{code:'CONTEXT_CONFLICT'})
  await assert.rejects(readWorkflowActionChoices(reader({editScope:'partial'}),inputs,['20'],'10'),{code:'FORBIDDEN'})
})

test('action context returns server-defined role level defaults and excludes downstream roles',async()=>{
  const r=reader(), choices=await readWorkflowActionChoices(r,{applicationId:'100',actionType:'send-message'},['20'],'10')
  assert.deepEqual(choices.roles,[{id:'executorLeader',name:'负责人',type:'common',higherId:'1',higherList:[{id:'1',name:'直属'}]}])
})
