import { test } from 'node:test'
import assert from 'node:assert/strict'
import { executeWorkflow } from '../dist/dispatch.js'
import { workflows } from '../dist/workflows.js'
import { buildWorkflowGraph, parseWorkflowGraph } from '../dist/workflow-graph.js'
import { CookieJar } from 'tough-cookie'

const jar = new CookieJar()
jar.setCookieSync('JSESSIONID=fixture; Path=/; Secure; HttpOnly', 'https://www.rishiqing.com')
const ctx = { environment: 'production', profile: 'free-fixture' }
const session = { version: 1, method: 'password', identity: { userId: '81', teamId: '7' }, cookies: jar.serializeSync(), accessToken: 'fixture', expiresAt: Date.now() + 3600000 }
const app = { id: '101', name: '自选流程', mode: 1, editControl: { initProcess: true } }
const steps = [{ id: '25', name: '申请' }, { id: '26', name: '审批' }, { id: '27', name: '归档' }]
const person = id => ({ id, showName: '人员' + id })
const command = project => project ? 'project workflow instance free ' : 'workflow instance free '
const link = (from, to) => ({ from, to })
const chain = ids => ['start', ...ids, 'end'].slice(1).map((to, i) => link(['start', ...ids][i], to))
const defaultInput = { applicationId: '101', stepIds: ['26', '25'], name: '按需发起', roles: [{ roleId: '55', userIds: ['82','83'] }] }
const data = x => Response.json({ code: 200, data: x })
function fixture(project = false, options = {}) {
  const calls = [], writes = []
  let graphReads = 0
  const transport = async (url, init) => {
    const path = url.pathname
    calls.push(path)
    if (path.endsWith('/authAjax')) return Response.json({ id: '81', username: 'fixture', token: 'fixture', team: { id: '7', name: '测试' }, success: true })
    if (path.endsWith('/member/state/independent')) return Response.json({ mainApp: 'rsq', vt: 'fixture', usersCount: 1, userLimit: 2, deadLine: '2100-01-01 00:00:00' })
    if (path.endsWith('/function/available')) return Response.json(['PLAN','PLAN_WORKFLOW','WORKFLOW'].map(funcName => ({funcName,status: (project ? funcName === 'WORKFLOW' : funcName !== 'WORKFLOW') ? 'disable' : 'enable' })))
    if (path.endsWith('/authorities/company/current')) return Response.json({})
    if (path.endsWith('/kanbanCrud')) return Response.json({ id: '70', coverId: null })
    if (path.endsWith('/kanbanChildCrud/list')) return Response.json(options.unbound ? [] : [{ id: '501', name: app.name, type: 'workflow', kanbanId: '70', flowApplicationId: app.id }])
    if (path.endsWith('/application/list')) return data([app])
    if (path.endsWith('/application')) return data({...app, ...(project && { workflowModuleSubType: 'projectWorkflow' }), ...options.app})
    if (path.endsWith('/step/info/names')) {
      assert.equal(url.searchParams.get('isContainAutoStep'),'true')
      return data(steps)
    }
    if (path.endsWith('/process/identities')) return data([{ id:'55', name:'审核人', users:[person('83')], limitUsers:options.unrestricted ? [] : [person('81'), person('82')] }])
    if (path.endsWith('/v1/department/list')) return Response.json([{id:'10',name:'测试部门',type:'top',parentId:null,displayOrder:0,childList:[],userList:[person('81'),person('82'),person('83')]}])
    if (path.endsWith('/v1/workflow/list')) return Response.json({rangeRadio:'part',adminRadio:'all',admin:[],range:[person('81'),person('83')],rangeDept:[]})
    if (path.endsWith('/step/info/adjust/init')) {
      const selected = url.searchParams.get('stepInfoIds').split(',')
      const xml = buildWorkflowGraph(app, selected.map(id => steps.find(s => s.id === id)), chain(selected)).content
      return data({stepInfoAdjustXml: xml, stepInfoConditionList: options.conditions ?? []})
    }
    if (path.endsWith('/step/info/listener/list')) return data(options.listeners ?? [])
    if (path.endsWith('/process/info/start/free/mode')) {
      assert.equal(init.method, 'POST')
      writes.push(JSON.parse(init.body))
      if (options.timeout) throw new Error('Connection interrupted')
      return data({ id:'612', processInfoId:'612' })
    }
    if (path.endsWith('/process/info/details')) return data({ id:'612', flowAppId:app.id, name:defaultInput.name, status:'doing', ...(project && {belongToProjectId:'70'}), processInfoStepList:writes[0].stepInfoIds.map((k,i)=>({id:String(700+i),originId:k})), ...options.process })
    if (path.endsWith('/process/info/adjust/get')) {
      if (options.delayed && graphReads++ === 0) return data('')
      return data(options.graph ?? writes[0].contentXml)
    }
    if (path.endsWith('/process/info/custom/role/list')) return data([{roleId:'55',userList:(options.badRole ? ['81'] : writes[0].identities[0].userIds.split(',')).map(person)}])
    throw new Error('Unexpected request '+path)
  }
  return { calls,writes,run:(action, input, opts = {}) => executeWorkflow(ctx,workflows.workflows.find(f=>f.command === command(project)+action),{
    ...(project && {projectId:'70'}),...input
  },session,{transport,approved:true,...opts}) }
}

test('free mode provides real choices, enforces project scope and independently reads back a custom graph and role assignments',async () => {
  for (const project of [true,false]) {
    const f=fixture(project,{delayed:true})
    const { result } = await f.run('context',{applicationId:app.id})
    assert.equal(result.scope.kind, project ? 'project' : 'standalone')
    assert.deepEqual(result.steps,steps)
    assert.deepEqual(result.roles[0].lockedUserIds,['83'])
    assert.equal(result.startCommand,command(project)+'start')
    assert.equal(f.writes.length,0)
    const edges=[link('start','26'),link('26','25'),link('26','27'),link('25','end'),link('27','end')]
    const {result:created} = await f.run('start',{...defaultInput,stepIds:steps.map(s=>s.id),links:edges})
    assert.equal(created.verified,true)
    assert.equal(created.processId,'612')
    assert.deepEqual(created.links,edges)
    assert.equal(created.target.command,project?'project workflow instance inspect':'workflow instance inspect')
    assert.deepEqual(f.writes[0].identities,[{id:'55',userIds:'82,83'}])
    assert.deepEqual(parseWorkflowGraph(f.writes[0].contentXml).edges.map(e=>e.from+'>'+e.to),['startEvent1>userTask26','userTask26>userTask25','userTask26>userTask27','userTask25>endEvent1','userTask27>endEvent1'])
    assert.equal(f.writes.length,1)
  }
})
test('ordinary ordered input starts only selected steps and preserves unchanged role defaults',async () => {
  const f=fixture()
  const {roles,...input}=defaultInput
  await f.run('start',input)
  assert.deepEqual(f.writes[0].identities,[{id:'55',userIds:'83'}])
  assert.deepEqual(parseWorkflowGraph(f.writes[0].contentXml).edges.map(e=>e.from+'>'+e.to),['startEvent1>userTask26','userTask26>userTask25','userTask25>endEvent1'])
})
test('free start stays offline for preview and blocks invalid choices, missing permission, protected defaults and active editor work',async () => {
  const preview=fixture()
  await preview.run('start',defaultInput,{dryRun:true})
  assert.deepEqual(preview.calls,[])
  for (const [project,options,input,code] of [
    [true,{unbound:true},{},'FORBIDDEN'],[false,{app:{mode:0}},{},'INVALID_INPUT'],
    [false,{app:{editControl:{}}},{},'FORBIDDEN'],[false,{},{stepIds:['99']},'INVALID_INPUT'],
    [false,{},{links:[link('start','26'),link('26','end')]},'INVALID_INPUT'],
    [false,{},{roles:[{roleId:'99',userIds:[]}]},'INVALID_INPUT'],
    [false,{},{roles:[{roleId:'55',userIds:['82']}]},'FORBIDDEN'],
    [false,{},{roles:[{roleId:'55',userIds:['83','99']}]},'FORBIDDEN'],
    [false,{conditions:[{id:'71'}]},{},'CONTEXT_CONFLICT'],[false,{listeners:[{id:'71'}]},{},'CONTEXT_CONFLICT']
  ]) {
    const f=fixture(project,options)
    await assert.rejects(f.run('start',{...defaultInput,...input}),{code})
    assert.equal(f.writes.length,0)
  }
})
test('free start reports the created resource on readback failures and never repeats a write after uncertainty',async () => {
  for (const opts of [{badRole:true},{process:{flowAppId:'550'}},{process:{processInfoStepList:[]}},{graph:buildWorkflowGraph(app,[steps[0]],chain(['25'])).content},{timeout:true}]) {
    const f=fixture(false,opts)
    await assert.rejects(f.run('start',defaultInput),error=>{
      assert.equal(error.details.writeReplay,false)
      if(!opts.timeout) assert.equal(error.details.resources.processId,'612')
      return true
    })
    assert.equal(f.writes.length,1)
  }
})

test('unrestricted roles still use the current workflow member visibility range',async () => {
  const f=fixture(false,{unrestricted:true})
  const {result}=await f.run('context',{applicationId:app.id})
  assert.deepEqual(result.visibleMembers.map(u=>u.id).sort(),['81','83'])
  await assert.rejects(f.run('start',{...defaultInput,roles:[{roleId:'55',userIds:['82']}]}),{code:'FORBIDDEN'})
  assert.equal(f.writes.length,0)
  await f.run('start',{...defaultInput,roles:[{roleId:'55',userIds:['81']}]})
  assert.deepEqual(f.writes[0].identities,[{id:'55',userIds:'81'}])
})
