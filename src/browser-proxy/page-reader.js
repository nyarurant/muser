'use strict';

// Serialized into the existing relay page. Only our initial blank document is observed.
// The normal relay WebSocket carries events for just one foreground read.
function installReader(send) {
  let job;
  function clear() {
    if (!job) return;
    clearTimeout(job.timer);
    job.events.abort();
    job.box.remove();
    job = null;
  }
  function start(q) {
    clear();
    const box = document.createElement('textarea');
    box.readOnly = true;
    box.value = q.marker;
    document.body.append(box);
    const events = new AbortController(), options = {signal:events.signal};
    const emit = (event,text) => send({type:'read-event',id:q.id,event,text});
    job = {id:q.id, box, events, timer:setTimeout(clear,60000)};
    let stage = 'arming';
    // Keep the job after a failure so the clearing copy can still replace the
    // clipboard text with the marker; read-end or the next start removes it.
    const fail = code => { if (stage !== 'done') { stage = 'done'; emit(code); } };
    function focus() {
      if (document.hidden || !document.hasFocus()) return;
      if (stage !== 'arming' && stage !== 'navigated') return;
      const first = stage === 'arming';
      box.focus();
      box.select();
      stage = first ? 'marker' : 'return';
      emit(first ? 'ready' : 'visible');
    }
    document.addEventListener('visibilitychange',()=>{
      if (document.hidden) {
        if (stage !== 'opening' && stage !== 'navigated') return fail('focus-lost');
      } else focus();
    }, options);
    window.addEventListener('focus',focus,options);
    document.addEventListener('copy',e=>{
      if (!e.isTrusted || !document.hasFocus() || document.hidden) return;
      e.preventDefault();
      // Before the result, a copy must not overwrite the clipboard text with
      // the selected marker; only the marker check and the final clear set it.
      if (stage !== 'marker' && stage !== 'done') return;
      e.clipboardData.setData('text/plain',q.marker);
      if (stage === 'done') clear();
      else stage = 'verify';
    },options);
    document.addEventListener('paste',e=>{
      if (!e.isTrusted || !document.hasFocus() || document.hidden) return;
      e.preventDefault();
      const text = e.clipboardData.getData('text/plain');
      if (stage === 'verify') {
        if (text !== q.marker) return fail('invalid');
        stage = 'verified';
        return;
      }
      // An early paste (sent before visible crossed the relay) or a repeat paste
      // after the result is not an error: ignore it and let the next paste count.
      if (stage !== 'return') return;
      if (!text.trim() || text.includes(q.marker)) return fail('invalid');
      if (new TextEncoder().encode(text).length > q.limit) return fail('large');
      stage = 'done';
      emit('result',text);
    },options);
    document.addEventListener('keydown',e=>{
      if (!e.isTrusted || e.key !== 'F9' || document.hidden || !document.hasFocus()) return;
      if (stage !== 'verified') return fail('invalid');
      stage = 'opening';
      const child = window.open('about:blank','_blank');
      if (!child) return fail('focus-lost');
      // Drop the opener before navigating. pagehide on our blank document
      // signals navigation, not completion of the destination's rendering.
      child.opener = null;
      child.addEventListener('pagehide',()=>{
        if (stage !== 'opening' || child.closed || document.hasFocus()) return fail('focus-lost');
        stage = 'navigated';
        emit('navigated');
      },{once:true,signal:events.signal});
      child.location.replace(q.url);
    },options);
    focus();
  }
  return {start,clear:id=>{if(!id || job?.id===id) clear();}};
}
module.exports={installReader};
