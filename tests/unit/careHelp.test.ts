/*
檔案用途：驗證求助資料轉接的病人／登入身分邊界與未知結果分類。
所在層：Bun isolated unit；實際 RLS 與競態另由 SQL／integration 驗證。
主要關聯：careHelp.ts、care-help.sql、careHelpConcurrency.test.ts。
*/
import { beforeEach, expect, mock, test } from 'bun:test'
let response: { data: unknown; error: unknown } = { data:null,error:null }
const calls: { name:string; args:unknown }[]=[]
mock.module('../../src/lib/supabase',()=>({supabase:{rpc:(name:string,args:unknown)=>{
  calls.push({name,args}); return {abortSignal:async()=>response}
}}}))
const { makeCareHelpCommand, fetchCareHelpBoard, sendCareHelpCommand, careHelpResultIsUnknown } = await import('../../src/lib/careHelp')
beforeEach(()=>{calls.length=0;response={data:null,error:null}})

test('creation binds scope, trims the need, and carries stable identifiers into retries',async()=>{
  const command=makeCareHelpCommand('patient-a','create',undefined,{kind:'respite',details:' Cover two hours ',neededAt:''})
  expect(command).toMatchObject({p_patient_id:'patient-a',p_action:'create',p_details:'Cover two hours',p_expected_revision:null})
  expect(command.p_command_id).not.toBe(command.p_request_id)
  response={data:{request_id:command.p_request_id,revision:1},error:null}
  await sendCareHelpCommand(command); await sendCareHelpCommand(command)
  expect(calls[0]).toEqual(calls[1])
})
test('rejects wrong patient and missing correction/result before any RPC',()=>{
  expect(()=>makeCareHelpCommand('','create')).toThrow('care_help_invalid')
  expect(()=>makeCareHelpCommand('patient-a','reply')).toThrow('care_help_invalid')
  expect(()=>makeCareHelpCommand('patient-a','create',undefined,{kind:'care',details:' ',neededAt:''})).toThrow('care_help_invalid')
  expect(()=>makeCareHelpCommand('patient-a','create',undefined,{kind:'care',details:'x'.repeat(501),neededAt:''})).toThrow('care_help_invalid')
  expect(()=>makeCareHelpCommand('patient-a','create',undefined,{kind:'care',details:'Help',neededAt:'invalid'})).toThrow('care_help_invalid')
  expect(calls).toHaveLength(0)
})
test('rejects mixed patient or old login responses and fails closed on malformed data',async()=>{
  response={data:{patient_id:'patient-a',user_id:'user-a',can_record:true,requests:[]},error:null}
  expect((await fetchCareHelpBoard('patient-a','user-a')).requests).toEqual([])
  await expect(fetchCareHelpBoard('patient-b','user-a')).rejects.toThrow('care_help_invalid_response')
  await expect(fetchCareHelpBoard('patient-a','user-b')).rejects.toThrow('care_help_invalid_response')
  response.data={patient_id:'patient-a',user_id:'user-a',can_record:true,requests:[{patient_id:'patient-b',history:[]}]}
  await expect(fetchCareHelpBoard('patient-a','user-a')).rejects.toThrow('care_help_invalid_response')
})
test('known rejection is retryable with a fresh decision; lost result keeps the same command',async()=>{
  for(const code of ['42501','40001','22023','23505','55P03','PGRST202']) expect(careHelpResultIsUnknown({code})).toBe(false)
  expect(careHelpResultIsUnknown(new TypeError('network failed'))).toBe(true)
  expect(careHelpResultIsUnknown({status:503,message:'unavailable'})).toBe(true)
  const command=makeCareHelpCommand('patient-a','create',undefined,{kind:'care',details:'Help',neededAt:''})
  response={data:{request_id:'wrong-request',revision:1},error:null}
  await expect(sendCareHelpCommand(command)).rejects.toThrow('care_help_unknown_result')
  const denied={code:'42501'}; response={data:null,error:denied}
  await expect(sendCareHelpCommand(command)).rejects.toEqual(denied)
})
