'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {validateContactConfig,contactLinks,contactCallAvailable}=require('../src/contact-widget.cjs');
const chatUrl='https://telemost.360.yandex.ru/user/12345678-90ab-cdef-1234-567890abcdef';
test('validates plain name and exact official Telemost contact URL, plus empty defaults',()=>{
 assert.deepEqual(validateContactConfig({name:'  Имя  ',chatUrl}),{name:'Имя',chatUrl});
 assert.deepEqual(validateContactConfig({name:'',chatUrl:''}),{name:'',chatUrl:''});assert.equal(validateContactConfig({name:'Тест',chatUrl:chatUrl+'?skip_app=1'}).chatUrl,chatUrl);
 for(const v of [{name:'',chatUrl},{name:'Имя',chatUrl:''},{name:'Имя',chatUrl,exec:'x'},{name:'\nИмя',chatUrl},{name:'Имя',chatUrl:chatUrl.replace('https','http')},{name:'Имя',chatUrl:chatUrl.replace('telemost.360.yandex.ru','evil.test')},{name:'Имя',chatUrl:chatUrl.replace('telemost.360.yandex.ru','user:pass@telemost.360.yandex.ru')},{name:'Имя',chatUrl:chatUrl+'?x=1'},{name:'Имя',chatUrl:chatUrl+'#x'},{name:'Имя',chatUrl:chatUrl+'/more'},{name:'Имя',chatUrl:'https://telemost.360.yandex.ru/user/%2e%2e'},{name:'Имя',chatUrl:'https://telemost.360.yandex.ru/user/a%2fb'},{name:'Имя',chatUrl:chatUrl.replace('telemost.360.yandex.ru','telemost.360.yandex.ru:444')},{name:'Имя',chatUrl:'javascript:alert(1)'}])assert.throws(()=>validateContactConfig(v));
});
test('contact opens exact chat without protocol and generates official private call only with capability',()=>{
 const config={name:'Контакт',chatUrl};
 let links=contactLinks(config,false);assert.equal(links.chatUrl,chatUrl);assert.equal(links.callUrl,null);assert.equal(links.videoUrl,chatUrl+'?skip_app=1');assert.equal(links.webUrl,chatUrl+'?skip_app=1');assert.equal(links.callAvailable,false);
 links=contactLinks(config,true);assert.equal(links.videoUrl,'messenger://call/create/private?user_id=12345678-90ab-cdef-1234-567890abcdef');assert.equal(links.callUrl,links.videoUrl);assert.equal(links.callAvailable,true);
 assert.equal(contactLinks({name:'',chatUrl:''},true).videoUrl,null);
});
test('native private call only available with registered known Yandex handler on Windows',()=>{
 const mock=(responses)=>(file,args)=>{assert.match(file,/reg\.exe$/i);assert.equal(args[0],'query');return responses.shift();};
 let yes=['HKEY_CLASSES_ROOT\\messenger\r\n    URL Protocol    REG_SZ\r\n','HKEY_CLASSES_ROOT\\messenger\\shell\\open\\command\r\n    (Default)    REG_SZ    "C:\\Program Files\\Yandex\\YandexTelemost\\YandexTelemost.exe" "%1"\r\n'];
 assert.equal(contactCallAvailable('win32',mock(yes.slice())),true);
 assert.equal(contactCallAvailable('linux',()=>assert.fail()),false);
 assert.equal(contactCallAvailable('win32',()=>{throw Error('not found')}),false);
 assert.equal(contactCallAvailable('win32',mock(['no URL',yes[1]])),false);
 assert.equal(contactCallAvailable('win32',mock([yes[0],'(Default) REG_SZ "C:\\Other\\messenger.exe" "%1"'])),false);
});
test('official existing group chat links preserve chat ID and never manufacture a group call',()=>{
 const id='0/0/12345678-90ab-cdef-1234-567890abcdef';
 for(const url of ['https://telemost.360.yandex.ru/chats/'+id,'https://telemost.yandex.ru/chats/'+id.replaceAll('/','%2F')]){
  const config={name:'Группа',chatUrl:url};assert.deepEqual(validateContactConfig(config),config);
  const links=contactLinks(config,true);assert.equal(links.chatUrl,url);assert.equal(links.videoUrl,url+'?skip_app=1');assert.equal(links.callUrl,null);assert.equal(links.callAvailable,false);assert.equal(links.kind,'group');
 }
 for(const url of ['https://telemost.360.yandex.ru/chats/../x','https://telemost.360.yandex.ru/chats/a/%2e%2e/b','https://telemost.360.yandex.ru/chats/a%252Fb','https://telemost.360.yandex.ru/chats/a%2Fb%3Fother','https://telemost.yandex.ru/chats/a//b','https://telemost.yandex.ru/chats/a?invite=x','https://telemost.360.yandex.ru/j/abc','https://telemost.360.yandex.ru/chat/invite/x','https://telemost.yandex.ru:444/chats/a'])assert.throws(()=>validateContactConfig({name:'Группа',chatUrl:url}));
});
test('optional local avatar is small PNG/JPEG data only; no external resources or fake file headers',()=>{
 const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jN6sAAAAASUVORK5CYII=';
 assert.deepEqual(validateContactConfig({name:'Контакт',chatUrl,avatar:png}),{name:'Контакт',chatUrl,avatar:png});
 assert.deepEqual(validateContactConfig({name:'Контакт',chatUrl,avatar:''}),{name:'Контакт',chatUrl,avatar:''});
 for(const avatar of ['https://example.test/a.png','file:///c:/avatar.png','data:image/svg+xml;base64,PHN2Zz4=','data:image/png;base64,PHN2Zz4=','data:image/jpeg;base64,PHN2Zz4=',png+'x','data:image/png;base64,'+'A'.repeat(200000)])assert.throws(()=>validateContactConfig({name:'Контакт',chatUrl,avatar}));
});
