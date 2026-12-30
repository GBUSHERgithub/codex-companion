'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {WindowsPac}=require('../src/win-pac.cjs');

const windows={skip:process.platform!=='win32'||process.arch!=='x64',timeout:40000};
const old='https://corp.invalid/rules.pac', pac='http://127.0.0.1:18902/0123456789abcdeffedcba9876543210/proxy.pac';
// Replace every external call. All variables below are private to the test
// process. Check both options at their actual x64 offsets in unmanaged memory.
const native=String.raw`
    static string effective=Environment.GetEnvironmentVariable("EFFECTIVE_TEST") ?? "";
    static bool WinHttpGetIEProxyConfigForCurrentUser(out Config config) {
      config = new Config();
      config.url = Marshal.StringToHGlobalUni(effective);
      if (Environment.GetEnvironmentVariable("WPAD_TEST")=="1") config.autoDetect=1;
      if (Environment.GetEnvironmentVariable("PROXY_TEST")=="1") config.proxy=Marshal.StringToHGlobalUni("manual");
      return true;
    }
    static void GlobalFree(IntPtr p) { Marshal.FreeHGlobal(p); }
    static bool InternetQueryOptionW(IntPtr handle,int option,ref Options data,ref int length) {
      if (handle!=IntPtr.Zero || option!=75 || length!=32 || data.size!=length || data.connection!=IntPtr.Zero ||
        data.count!=1 || Marshal.ReadInt32(data.data)!=10) return false;
      int flags=Int32.Parse(Environment.GetEnvironmentVariable("FLAGS_TEST"));
      if (flags==-1) return false;
      Marshal.WriteInt32(data.data,8,flags);
      return true;
    }
    public static bool InternetSetOptionW(IntPtr handle,int option,IntPtr p,int length) {
      return handle == IntPtr.Zero && p == IntPtr.Zero && length == 0 && (option==39 || option==37);
    }
    static bool InternetSetOptionW(IntPtr handle,int option,ref Options data,int length) {
      if (handle!=IntPtr.Zero || option!=75 || length!=32 || data.size!=length || data.connection!=IntPtr.Zero ||
        Marshal.ReadInt32(data.data)!=4) return false;
      int flags=Int32.Parse(Environment.GetEnvironmentVariable("WRITE_FLAGS_TEST"));
      if (data.count != (flags<0 ? 1 : 2)) return false;
      if (flags>=0 && (Marshal.ReadInt32(data.data,16)!=1 || Marshal.ReadInt32(data.data,24)!=flags)) return false;
      string next = Marshal.PtrToStringUni(Marshal.ReadIntPtr(data.data,8));
      if (next.Length==0) Environment.SetEnvironmentVariable("EXISTS_TEST",Environment.GetEnvironmentVariable("WIN_EMPTY_TEST"));
      if (Environment.GetEnvironmentVariable("STALE_TEST")!="1") effective=next;
      return true;
    }
`;
const registry=String.raw`function Test-Managed { return $false }
$mock=[pscustomobject]@{}
$mock | Add-Member ScriptMethod GetValueNames { if ($env:EXISTS_TEST -eq '1') { 'AutoConfigURL' } }
$mock | Add-Member ScriptMethod GetValueKind { return 'String' }
$mock | Add-Member ScriptMethod GetValue {
  if ($args[0] -eq 'ProxyEnable') { return 0 }
  if ($env:EXISTS_TEST -ne '1') { return $args[1] }
  if ($null -eq $args[1]) { return '' }
  return [string]$request.expected
}
$mock | Add-Member ScriptMethod SetValue { $env:EXISTS_TEST='1' }
$mock | Add-Member ScriptMethod DeleteValue { $env:EXISTS_TEST='0' }
$mock | Add-Member ScriptMethod Dispose {}
`;
function fixture(env){
  return new WindowsPac({run:async(exe,args,opts)=>{
    const req=JSON.parse(opts.env.COMPANION_PAC_REQUEST);
    const source=opts.input
      .replace(/function Test-Managed[\s\S]+?function Get-PacState/,()=>registry+'function Get-PacState')
      .replace(/    \[DllImport[\s\S]+?    public static string EffectiveUrl/,native+'    public static string EffectiveUrl')
      .replace(/\[Microsoft\.Win32\.Registry\]::CurrentUser.OpenSubKey\([^\n]+?\)/g,()=>'$mock')
      .replace(/\[Microsoft\.Win32\.RegistryValueKind\]::String/g,"'String'")
      .replace(/\[Microsoft\.Win32\.RegistryValueOptions\]::DoNotExpandEnvironmentNames/g,'0')
      .replace('if ($changed) { Publish-Change }',()=>String.raw`if ($changed) {
    Publish-Change
    if ($request.next -eq '' -and (($env:EXISTS_TEST -eq '1') -ne $request.exists)) { throw 'restore mismatch' }
  }`)
      .replace('CodexCompanionPacMutation','MockPacNative'+process.pid);
    assert.doesNotMatch(source,/DllImport|Win32\.Registry|HKCU|HKLM|Set-ItemProperty|OpenSubKey/i);
    const res=spawnSync(exe,args,{...opts,env:{...opts.env,EFFECTIVE_TEST:req.expected||'',EXISTS_TEST:req.expected?'1':'0',
      WRITE_FLAGS_TEST:'-1',FLAGS_TEST:'-1',WIN_EMPTY_TEST:'0',...env},input:source,encoding:'utf8',stdio:'pipe'});
    if(res.status!==0)throw Error('Native test failure');
    return {stdout:res.stdout};
  }});
}
test('Windows applies just the automatic URL and checks effective settings on both sides',windows,async()=>{
  assert.equal(await fixture({}).replace(old,pac),true);
  await assert.rejects(fixture({EFFECTIVE_TEST:'https://external.invalid/'}).replace(old,pac));
  await assert.rejects(fixture({STALE_TEST:'1'}).replace(old,pac));
  assert.equal(await fixture({}).replace(pac,old),true);
  assert.equal(await fixture({}).replace(pac,pac.replace('18902','18903')),true);
});

test('An empty URL requires unambiguous direct-only UI and effective native settings',windows,async()=>{
  const direct={FLAGS_TEST:'1',WRITE_FLAGS_TEST:'5'};
  assert.equal((await fixture(direct).read()).direct,true);
  assert.equal(await fixture(direct).replace('',pac,true,false),true);
  for(const change of [{FLAGS_TEST:'9'},{FLAGS_TEST:'-1'},{WPAD_TEST:'1'},{PROXY_TEST:'1'}]){
    const os=fixture({...direct,...change});
    assert.equal((await os.read()).direct,false);
    await assert.rejects(os.replace('',pac,true,false));
  }
});

test('Direct restoration removes the temporary PAC bit, keeps new flags and restores blank versus absent',windows,async()=>{
  for(const [flags,written,exists] of [[5,1,false],[5,1,true],[13,9,true],[7,3,false],[1,-1,true]]){
    const os=fixture({FLAGS_TEST:String(flags),WRITE_FLAGS_TEST:String(written),WIN_EMPTY_TEST:exists?'0':'1'});
    assert.equal(await os.replace(pac,'',exists),true);
  }
});
