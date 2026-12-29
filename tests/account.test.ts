import {test,expect} from 'bun:test'
import {mkdtempSync,rmSync,readFileSync,statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {generateKeyPair,SignJWT} from 'jose'
import {Account, startLogin, verifyIdentity} from '../src/account'
import {Provider} from '../src/provider'
const scope='openid offline_access resource.invoke chatgpt.tokens.use.direct'
const key=await generateKeyPair('RS256')
async function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'rupture-login-'))
 const requests:URLSearchParams[]=[]
 let grants=scope
 const account=new Account(dir,async body=>{
  requests.push(body)
  return {access_token:'access-'+requests.length, refresh_token:'refresh-'+requests.length, scope:grants,token_type:'Bearer',expires_in:3600,id_token:'id'}
 },async(_id,client,nonce)=>{expect(client).toBe('issued');expect(nonce).toBeTruthy();return 'subject'})
 const login=async()=>{
  const attempt=account.begin()
  const callback=new URL(attempt.url.searchParams.get('redirect_uri')!)
  callback.search=new URLSearchParams({state:attempt.url.searchParams.get('state')!,code:'example',client_id:'issued'}).toString()
  return account.finish(attempt,callback)
 }
 return {dir,requests,account,login,deny:()=>{grants='openid'},close:()=>rmSync(dir,{recursive:true,force:true})}
}
test('ChatGPT login binds host, state and consent, stores only in account directory', async()=>{
 const f=await fixture()
 try{
 const a=f.account.begin()
 expect(a.url.origin).toBe('https://auth.openai.com')
 expect(a.url.searchParams.get('agent_name_hint')).toBe('Rupture')
 expect(a.url.searchParams.get('code_challenge_method')).toBe('S256')
 expect(a.url.searchParams.get('client_id')).toBe('dynamic_agent_client')
 expect(a.url.searchParams.get('ext_agent_host_id')).toBe(f.account.begin().url.searchParams.get('ext_agent_host_id'))
 expect(a.url.searchParams.has('code_verifier')).toBe(false)
 await expect(f.account.finish(a,new URL('http://127.0.0.1:1455/auth/callback?state=wrong&code=bad'))).rejects.toThrow()
 expect(f.requests.length).toBe(0)
 await f.login()
 expect(f.requests[0].get('code_verifier')).toBeTruthy()
 expect(await f.account.access()).toBe('access-1')
 expect(f.account.status()).toBe('connected')
 if(process.platform==='linux')expect(statSync(join(f.dir,'account.json')).mode&0o777).toBe(0o600)
 f.account.logout()
 expect(f.account.status()).toBe('signed-out')
 expect(f.account.begin().url.searchParams.get('client_id')).toBe('issued')
 expect(readFileSync(join(f.dir,'account.json'),'utf8')).not.toContain('refresh-1')
 await expect(f.account.access()).rejects.toThrow()
 f.deny()
 await expect(f.login()).rejects.toThrow(/permission/)
 expect(f.account.status()).toBe('signed-out')
 }finally{f.close()}
})
test('verify identity validates signature, nonce and audience',async()=>{
 const jwt=await new SignJWT({nonce:'nonce'}).setProtectedHeader({alg:'RS256'}).setIssuer('https://auth.openai.com').setSubject('subject').setAudience('issued').setExpirationTime('2m').sign(key.privateKey)
 expect(await verifyIdentity(jwt,'issued','nonce',key.publicKey)).toBe('subject')
 await expect(verifyIdentity(jwt,'issued','wrong',key.publicKey)).rejects.toThrow()
 await expect(verifyIdentity(jwt,'wrong','nonce',key.publicKey)).rejects.toThrow()
})
test('rotating refresh is serialized and logout removes secrets',async()=>{
 const f=await fixture()
 try{
 await f.login()
 const later=Date.now()+3700_000
 expect(await Promise.all([f.account.access(later),f.account.access(later)])).toEqual(['access-2','access-2'])
 expect(f.requests.length).toBe(2)
 expect(f.requests[1].get('refresh_token')).toBe('refresh-1')
 expect(f.requests[1].get('client_id')).toBe('issued')
 }finally{f.close()}
})
test('loopback callback refuses mismatched state before successful exchange',async()=>{
 const f=await fixture()
 try{
 const pending=startLogin(f.account,0,5000)
 const u=new URL(pending.url.searchParams.get('redirect_uri')!)
 u.searchParams.set('state','bad')
 expect((await fetch(u)).status).toBe(400)
 u.searchParams.set('state',pending.url.searchParams.get('state')!)
 u.searchParams.set('client_id','issued')
 u.searchParams.set('code','test')
 expect((await fetch(u)).ok).toBe(true)
 await pending.done
 expect(f.account.status()).toBe('connected')
 }finally{f.close()}
})
test('ChatGPT model must not fall back to API key when signed out',async()=>{
 const provider=new Provider()
 await expect(provider.stream('chatgpt/gpt-5.4-mini','',[],[],new AbortController().signal,()=>{})).rejects.toThrow(/rupture login/)
})
