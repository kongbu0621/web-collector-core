// Run with the absolute path to a separately built repository. Local fixtures only.
import {pathToFileURL} from 'node:url';import {join,isAbsolute} from 'node:path';
import {createRequire} from 'node:module';import {setTimeout as delay} from 'node:timers/promises';
import {readFile} from 'node:fs/promises';import http from 'node:http';import assert from 'node:assert/strict';
const root=process.argv[2];assert.ok(root&&isAbsolute(root));
const load=path=>import(pathToFileURL(join(root,path)));
const {launchBrowser}=await load('dist/backends/browser-launch.js');
const {BrowserBackend}=await load('dist/backends/browser.js');
const {GuardProxy}=await load('dist/backends/guard-proxy.js');
const {validateConfig}=await load('dist/index.js');const {source}=await load('tests/fixture.mjs');
const {chromium}=createRequire(join(root,'package.json'))('playwright');
const config=validateConfig(source({mode:'browser',respect_robots_txt:false}));
const files={backend:'chromium',build:'chromium-headless',version:'fixture',executable:'/fixture',directory:'/fixture'};
let closes=0;const launch=chromium.launch;chromium.launch=async()=>({version:()=>{throw new Error('post-create version failure');},close:async()=>{closes++;}});
let launchCode;try{await launchBrowser(files,true,new AbortController().signal);}catch(error){launchCode=error.code;}finally{chromium.launch=launch;}
const entered=Promise.withResolvers(),release=Promise.withResolvers();
const proxy=new GuardProxy(config,async()=>{entered.resolve();await release.promise;});await proxy.start();
const url=new URL(proxy.url),request=http.request({hostname:url.hostname,port:url.port,path:'http://127.0.0.1:1/',headers:{'proxy-authorization':'Basic '+Buffer.from(url.username+':'+url.password).toString('base64')}});
request.on('error',()=>{});request.on('response',res=>{res.on('error',()=>{});res.resume();});request.end();await entered.promise;
let closeDone=false;const proxyClose=proxy.close().then(()=>{closeDone=true;});await delay(100);const proxyClosedBeforeAuthorizationFinished=closeDone;release.resolve();await proxyClose;
const backend=new BrowserBackend(config,files,{ensureRobots:async()=>{},pace:async()=>{}},'/unused-fixture');let proxyCloses=0;
backend.proxy.close=async()=>{proxyCloses++;await delay(20);};const first=backend.close(),second=backend.close();await Promise.all([first,second]);
console.log(JSON.stringify({runtime:JSON.parse(await readFile(join(root,'package.json'),'utf8')).version,launchCode,postCreateBrowserCloses:closes,proxyClosedBeforeAuthorizationFinished,sharedBackendClose:first===second,backendProxyCloses:proxyCloses},null,2));
