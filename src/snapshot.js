function clean(value, key = '') {
  if (/^(?:input|output|total|cached|cache_read|cache_creation|prompt|completion)[_-]?tokens?$/i.test(key)) return value;
  if (/secret|token|password|authorization|api[_-]?key|credential|environment|env(?:_|$)/i.test(key)) return '[REDACTED]';
  if (Array.isArray(value)) return value.map(v => clean(v, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, clean(v,k)]));
  if (typeof value === 'string') return value
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b/g, '[REDACTED_SECRET]')
    .replace(/\/(?:Users|home)\/[^\s"'`]+/g, '[LOCAL_PATH]')
    .replace(/\b[A-Z]:\\Users\\[^\s"'`]+/gi, '[LOCAL_PATH]');
  return value;
}
export function sanitizedSnapshot(trace) {
  const spans = trace.order.map(s => clean({id:s.uid,parent:s.parentUid,name:s.name,service:s.service,startNs:s.start,durationNs:s.duration,status:s.statusCode,attributes:s.attributes,resourceAttributes:s.resourceAttributes,events:s.events}));
  const data=JSON.stringify(spans).replace(/</g,'\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sanitized Agent Trace</title><style>
  body{font:14px system-ui;margin:20px;color:#20242b;background:#f8fafc}h1{font-size:21px}.note{color:#515968}.layout{display:grid;grid-template-columns:1fr;gap:16px}.rows{border:1px solid #d9dee8;background:white;max-height:65vh;overflow:auto}.row{display:grid;grid-template-columns:minmax(190px,28%) 1fr;align-items:center;gap:10px;padding:6px 10px;border-bottom:1px solid #edf0f4;cursor:pointer}.row:hover{background:#f0f5ff}.label{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.track{height:16px;position:relative;background:linear-gradient(90deg,#fafbfc,#fff)}.bar{position:absolute;top:2px;height:12px;background:#5188dd;border-radius:3px;min-width:2px}.details{white-space:pre-wrap;overflow:auto;max-height:40vh;background:#fff;border:1px solid #d9dee8;padding:12px}.small{font-size:12px;color:#626b7b}</style></head><body><h1>Sanitized Agent Trace</h1><p class="note">Standalone offline trace snapshot. Sensitive key values, common credentials, and local paths are redacted.</p><div class="small">${spans.length} spans · data embedded in this file · no network access</div><div class="layout"><div id="waterfall" class="rows"></div><section><h2>Span details</h2><pre id="span-details" class="details">Select a span to inspect its sanitized attributes and tool inputs/outputs.</pre></section></div><script>
  const spans=${data}, rows=document.getElementById('waterfall'), detail=document.getElementById('span-details');
  const min=Math.min(...spans.map(s=>s.startNs)), max=Math.max(...spans.map(s=>s.startNs+s.durationNs),min+1), width=max-min;
  for(const span of spans){const row=document.createElement('div');row.className='row';const label=document.createElement('span');label.className='label';label.textContent=span.name+' · '+span.service;const track=document.createElement('div');track.className='track';const bar=document.createElement('div');bar.className='bar';bar.style.left=((span.startNs-min)/width*100)+'%';bar.style.width=Math.max(.3,span.durationNs/width*100)+'%';track.append(bar);row.append(label,track);row.addEventListener('click',()=>{detail.textContent=JSON.stringify(span,null,2)});rows.append(row)}
  </script></body></html>`;
}
