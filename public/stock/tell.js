/* "Tell Eagle I what to change" on the pages that open from an email (draw request, weekly report,
   who's-working notice). Eagle I rewrites the draft; it still waits for approval. Shown only while
   the page's Approve bar is (the draft is waiting). Usage: <div id="tell" data-url="/api/..."></div> */
(function(){
  const box=document.getElementById('tell'),bar=document.getElementById('bar');
  if(!box||!box.dataset.url)return;
  const css=document.createElement('style');
  css.textContent=`#tell{margin:22px 0 8px;background:rgba(21,19,15,.92);border:1.5px solid rgba(212,175,97,.35);border-radius:18px;padding:16px 18px}
#tell h2{font-family:'Cormorant Garamond',Georgia,serif;font-size:26px;margin:0 0 4px;color:#f6ecd4}#tell p{margin:0 0 10px;color:#cfc5ae;font-size:17px}
#tell textarea{width:100%;box-sizing:border-box;font:inherit;font-size:18px;color:#f3ecdc;background:#100e0b;border:1.5px solid rgba(212,175,97,.35);border-radius:14px;padding:12px 14px;min-height:90px}
#tell .r{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}#tell .r button{flex:1 1 140px}#tell .ok{color:#a9e2a0;font-weight:800;margin-top:10px}#tell .no{color:#ffb4a3;font-weight:700;margin-top:10px}`;
  document.head.appendChild(css);
  const mic=window.SpeechRecognition||window.webkitSpeechRecognition;
  box.innerHTML=`<h2>💬 Want something changed?</h2><p>Tell Eagle I, like “make it shorter” or “say Thursday, not Wednesday”. It rewrites it, and you approve it after.</p>
    <textarea id="tell-in" aria-label="What to change"></textarea>
    <div class="r"><button class="go" id="tell-go">✓ Change it</button>${mic?'<button id="tell-mic">🎤 Say it</button>':''}</div><div id="tell-msg"></div>`;
  const sync=()=>{box.hidden=!!(bar&&bar.hidden);};sync();
  if(bar)new MutationObserver(sync).observe(bar,{attributes:true,attributeFilter:['hidden']});
  const go=document.getElementById('tell-go'),msg=document.getElementById('tell-msg'),inp=document.getElementById('tell-in');
  go.onclick=async()=>{
    const said=inp.value.trim();if(said.length<2){msg.className='no';msg.textContent='Say or type what to change.';return;}
    go.disabled=true;go.textContent='Eagle I is changing it…';msg.textContent='';
    try{const r=await fetch(box.dataset.url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({said})});const j=await r.json().catch(()=>({}));
      if(!r.ok)throw new Error((j.error&&j.error.message)||'That didn’t work.');
      msg.className='ok';msg.textContent='✓ '+String(j.changed||'Changed').replace(/[.\s]+$/,'')+'. Showing the new version…';setTimeout(()=>location.replace(location.pathname+'?v='+Date.now()),1300);}
    catch(e){go.disabled=false;go.textContent='✓ Change it';msg.className='no';msg.textContent=e.message;}
  };
  const m=document.getElementById('tell-mic');
  if(m)m.onclick=()=>{const r=new mic();r.lang='en-US';m.textContent='🎤 Listening…';m.disabled=true;r.onresult=e=>{inp.value=(inp.value?inp.value+' ':'')+e.results[0][0].transcript;};r.onend=r.onerror=()=>{m.textContent='🎤 Say it';m.disabled=false;};r.start();};
})();
