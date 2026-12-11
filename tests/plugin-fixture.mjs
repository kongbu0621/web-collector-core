import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {discoveryFixture,discoverySource} from './discovery-fixture.mjs';
export {discoveryFixture};
export const defaultCode=await readFile(new URL('../examples/adapters/mixed-pages.mjs',import.meta.url),'utf8');
export async function adapterManifest(root,{code=defaultCode,id='mixed-pages',version='1.0.0',seeds=[]}={}){
  await mkdir(root,{recursive:true});const module=join(root,'adapter.mjs'),manifest=join(root,'adapters.json');
  await writeFile(module,code);
  await writeFile(manifest,JSON.stringify({schema_version:'1',adapters:[{id,version,module:'adapter.mjs',sha256:createHash('sha256').update(code).digest('hex'),seed_urls:seeds}]}));
  return manifest;
}
export const pluginSource=(extra={})=>discoverySource({extraction:{adapter:'plugin',id:'mixed-pages',version:'1.0.0',required_fields:['title']},...extra});
export const moduleCode=body=>`export default {api_version:'1',id:'mixed-pages',version:'1.0.0',async parse(context){${body}}};`;
export const validResult="{api_version:'1',validation:'valid',records:[{id:'one',payload:{title:'Adapter result'}}],links:[]}";
