import type { SourceConfig, CollectedRecord } from '../contracts/schemas.js';
import { CollectorError } from '../contracts/errors.js';
import { requestKey } from '../contracts/request-key.js';
import { hash } from '../contracts/hash.js';
export function makeRecords(url:string,source:SourceConfig,run_id:string,payloads:CollectedRecord['payload'][],identities:unknown[]=[],requireIdentity=false):CollectedRecord[]{
  const ids=new Set<string>();
  if(payloads.length>source.limits.max_records_per_page)throw new CollectorError('BUDGET_EXCEEDED','validation','Page exceeds the record limit.');
  return payloads.map((payload,index)=>{
    for(const key of source.extraction.required_fields){const value=payload[key];if(value===null||value===undefined||typeof value==='string'&&!value.trim())
      throw new CollectorError('CONTENT_INVALID','validation','A required extracted field is missing or blank.');}
    let source_record_id:string|null=null;const identity=identities[index];
    if(requireIdentity||identity!==undefined&&identity!==null){
      if(!['string','number'].includes(typeof identity)||typeof identity==='number'&&!Number.isFinite(identity)||typeof identity==='string'&&!identity.trim())
        throw new CollectorError('CONTENT_INVALID','validation','The configured identity field must be a nonempty string or finite number.');
      source_record_id=String(identity);if(ids.has(source_record_id))throw new CollectorError('CONTENT_INVALID','validation','A page contains duplicate source record IDs.');ids.add(source_record_id);
    }
    const scope = source.http_request && source.http_request.method !== 'GET' ? requestKey(source, url) : source.source_id;
    return{schema_version:'4',run_id,source_id:source.source_id,source_record_id,
      record_key:hash(source_record_id===null?[scope,'url-position',url,index]:[scope,'id',source_record_id]),
      url,collected_at:new Date().toISOString(),published_at:null,content_hash:hash(payload),payload};
  });
}
