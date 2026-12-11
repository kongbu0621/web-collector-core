// Trusted, self-contained local adapter. No imports, additional network requests or filesystem access.
export default {
  api_version: '1', id: 'mixed-pages', version: '1.0.0',
  parse({page, options, extract}) {
    if (page.media_type === 'application/json') {
      const list = JSON.parse(page.text);
      if (list.kind !== 'listing' || !Array.isArray(list.details) || !list.details.every(url => typeof url === 'string') || (list.next !== null && typeof list.next !== 'string'))
        throw new Error('Listing contract mismatch');
      return {api_version:'1', validation:'valid_empty', records:[], links:[
        ...(list.next === null ? [] : [{url:list.next,kind:'next'}]),
        ...list.details.map(url => ({url,kind:'link'})),
      ]};
    }
    const records = extract({adapter:'html',fields:{title:{selector:'h1'}},required_fields:['title']});
    for (const record of records) record.payload.title = String(options.title_prefix ?? '') + record.payload.title;
    return {api_version:'1',validation:'valid',records,links:[]};
  },
};
