/*
檔案用途：驗證手冊資料邊界、Unicode 長度與未知寫入結果的固定識別碼。
所在層：Bun isolated unit；真正授權與競態由 SQL／integration 驗證。
主要關聯：careHandbook.ts、care-handbook.sql。
*/
import { beforeEach, expect, mock, test } from 'bun:test'
let response:{data:unknown;error:unknown}={data:null,error:null}
const calls:{name:string;args:Record<string,unknown>}[]=[]
mock.module('../../src/lib/supabase',()=>({supabase:{rpc:(name:string,args:Record<string,unknown>)=>{
  calls.push({name,args});return {abortSignal:async()=>response}
}}}))
const {emptyPreference,validPreference,parseHandbookPreferences,readHandbookPreferences,saveCarePreference}=await import('../../src/lib/careHandbook')
const row={id:'entry-a',patient_id:'patient-a',category:'tip',content:'A synthetic preference',source:'self',source_note:'',revision:1,updated_at:'2026-10-26T04:00:00Z'}
const snapshot=()=>({patient_id:'patient-a',user_id:'user-a',patient_name:'Synthetic person',can_record:true,read_at:'2026-10-26T04:00:00Z',preferences:[{...row}]})
beforeEach(()=>{calls.length=0;response={data:snapshot(),error:null}})
test('rejects mixed patient, changed login, malformed provenance and revisions',async()=>{
  expect((await readHandbookPreferences('patient-a','user-a')).preferences).toHaveLength(1)
  await expect(readHandbookPreferences('patient-b','user-a')).rejects.toThrow('handbook_invalid_response')
  await expect(readHandbookPreferences('patient-a','user-b')).rejects.toThrow('handbook_invalid_response')
  for(const change of [{patient_id:'patient-b'},{source:'doctor'},{revision:0},{revision:1.5},{updated_at:'invalid'},{content:null}]) {
    expect(()=>parseHandbookPreferences({...snapshot(),preferences:[{...row,...change}]},'patient-a','user-a')).toThrow()
  }
})
test('code point limits agree with PostgreSQL char_length, including non-BMP characters',()=>{
  const draft={...emptyPreference(),content:'😀'.repeat(1000),source_note:'😀'.repeat(120)}
  expect(validPreference(draft)).toBe(true)
  expect(validPreference({...draft,content:draft.content+'x'})).toBe(false)
  expect(validPreference({...draft,source_note:draft.source_note+'x'})).toBe(false)
  expect(validPreference({...draft,content:'  \n  '})).toBe(false)
})
test('retry sends the same row ID and expected revision without client actor fields',async()=>{
  const draft={...emptyPreference(),content:' Synthetic note ',source_note:' Source '}
  response={data:null,error:{message:'connection lost'}}
  await expect(saveCarePreference('patient-a',draft)).rejects.toEqual(response.error)
  response={data:null,error:null}
  await saveCarePreference('patient-a',draft)
  expect(calls[0]).toEqual(calls[1])
  expect(calls[1].args).toEqual({p_patient_id:'patient-a',p_id:draft.id,p_expected_revision:null,p_category:'routine',p_content:'Synthetic note',p_source:'unconfirmed',p_source_note:'Source',p_delete:false})
})
test('invalid drafts never reach the server and known denials remain errors',async()=>{
  await expect(saveCarePreference('patient-a',emptyPreference())).rejects.toThrow('handbook_invalid')
  expect(calls).toHaveLength(0)
  response={data:null,error:{code:'42501'}}
  await expect(readHandbookPreferences('patient-a','user-a')).rejects.toEqual(response.error)
})
