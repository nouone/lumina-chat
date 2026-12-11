const get = async (url) => {
  const r = await fetch(url, { headers: { Accept: "application/json" } });
  return r.json();
};
const main = async () => {
  const mon = await get("http://127.0.0.1:8080/api/monitor");
  const reqs = mon.requests || [];
  let n = 0, prompt = 0, cached = 0, out = 0, promptMs = 0, decodeMs = 0, draftOff = 0, draftAcc = 0, ttft = [];
  const ppRates = [], decRates = [], hits = [];
  for (const r of reqs) {
    const t = r.timings || {};
    if (!t.prompt_ms) continue;
    n++;
    prompt += t.prompt_n || 0; cached += t.cache_n || 0;
    out += t.predicted_n || 0;
    promptMs += t.prompt_ms || 0; decodeMs += t.predicted_ms || 0;
    draftOff += t.draft_n || 0; draftAcc += t.draft_n_accepted || 0;
    if (t.prompt_per_second) ppRates.push(t.prompt_per_second);
    if (t.predicted_per_second) decRates.push(t.predicted_per_second);
    if (r.wallclock_s != null && t.cache_n != null) hits.push(t.cache_n / Math.max(1, (t.cache_n || 0) + (t.prompt_n || 0)));
    if (r.first_token_s != null) ttft.push(r.first_token_s);
  }
  const med = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
  console.log(JSON.stringify({
    requests: n,
    prompt_tokens_uncached: prompt, cached_tokens: cached,
    cache_hit_rate: +(cached / (prompt + cached)).toFixed(3),
    output_tokens: out,
    weighted_prompt_tok_s: +(prompt / (promptMs / 1000)).toFixed(1),
    weighted_decode_tok_s: +(out / (decodeMs / 1000)).toFixed(1),
    pp_min: Math.min(...ppRates), pp_med: med(ppRates), pp_max: Math.max(...ppRates),
    dec_min: Math.min(...decRates), dec_med: med(decRates), dec_max: Math.max(...decRates),
    ttft_med_s: med(ttft), ttft_max_s: Math.max(...ttft),
    draft_accept_rate: +(draftAcc / Math.max(1, draftOff)).toFixed(3),
    draft_offered: draftOff, draft_accepted: draftAcc,
    engine: mon.engine ? { version: mon.engine.version, quant: mon.engine.quant, kv: mon.engine.kv, vram_free_mib: mon.engine.vram_free_mib, arena_mib: mon.engine.arena_mib, expert_cache_mib: mon.engine.expert_cache_mib, ram_experts_mib: mon.engine.ram_experts_mib, expert_slots: mon.engine.expert_slots, expert_total: mon.engine.expert_total, mtp_max: mon.engine.mtp_max, max_context: mon.engine.max_context } : null,
    live: mon.live
  }, null, 1));
};
main().catch(e => console.error(e.message));
