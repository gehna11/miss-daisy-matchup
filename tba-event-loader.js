// Loads an event from The Blue Alliance (TBA) API v3 and turns it into the app's data format.
// Needs a free TBA "Read API Key" (thebluealliance.com -> Account -> Read API Keys), set in js/settings.js.
//
// Situations:
//  - The event has results: uses that event's rankings, OPR / component OPR, and qualification scores.
//  - The event hasn't started: uses each team's most recent EARLIER event this season as a starting point.
//  - A team hasn't played yet this season (e.g. week 1): uses how strong it was LAST season, as a light
//    starting point only ("better than X% of teams at its last event"). Last season's point totals are
//    from a different game, so only the team's standing compared to others is used, not the raw numbers.
(function () {
  'use strict';
  const BASE = 'https://www.thebluealliance.com/api/v3';
  const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  const round2 = v => (v === undefined || v === null || !Number.isFinite(v)) ? null : Math.round(v * 100) / 100;

  // Website mode: the team website opens the app as index.html?server=/api/robot-matchup.
  // Then TBA data comes through the website's own server (which keeps the key, so no key is
  // sent from the page), and our own scouting data is added. Only an address on the same
  // website is allowed (it must start with a single "/"). Without ?server= nothing changes.
  function serverBase() {
    try {
      const s = new URLSearchParams(location.search).get('server') || '';
      return /^\/(?!\/)[A-Za-z0-9\/_-]*$/.test(s) ? s.replace(/\/+$/, '') : '';
    } catch (e) { return ''; }
  }
  const SERVER = serverBase();

  async function get(path, apiKey) {
    let r;
    try {
      r = SERVER
        ? await fetch(SERVER + '/tba' + path)
        : await fetch(BASE + path, { headers: { 'X-TBA-Auth-Key': apiKey } });
    } catch (e) {
      throw new Error(SERVER ? 'Could not reach the team website\'s server.'
        : 'Could not reach The Blue Alliance. Check the internet connection.');
    }
    if (SERVER && (r.status === 401 || r.status === 403)) throw new Error('The team website\'s server could not get data from The Blue Alliance.');
    if (r.status === 401) throw new Error('The Blue Alliance did not accept that API key.');
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('The Blue Alliance returned an error (' + r.status + ').');
    return r.json();
  }

  // Component OPR names look like "hubAutoFuelCount". Find one by a piece of its name.
  function pickCopr(coprs, fragment) {
    if (!coprs) return {};
    const name = Object.keys(coprs).find(k => norm(k).includes(fragment));
    return name ? coprs[name] : {};
  }
  function statsFrom(oprs, coprs) {
    return {
      all: coprs || {},  // EVERY point breakdown TBA has this season ({ name: { frcN: value } }), whatever the game
      opr: (oprs && oprs.oprs) || {},
      auto_fuel: pickCopr(coprs, 'hubautofuel'),
      teleop_fuel: pickCopr(coprs, 'hubteleopfuel'),
      auto_tower: pickCopr(coprs, 'autotowerpoints'),
      endgame_tower: pickCopr(coprs, 'endgametowerpoints'),
    };
  }

  // One team's point breakdowns: { "Total Auto Points": 27.3, ... } (only the ones TBA has for it).
  function teamBreakdowns(all, teamKey) {
    const out = {};
    for (const name in (all || {})) {
      const v = round2((all[name] || {})[teamKey]);
      if (v !== null) out[name] = v;
    }
    return out;
  }

  // Runs jobs a few at a time so we don't flood TBA with requests.
  async function inBatches(items, size, job) {
    const out = [];
    for (let i = 0; i < items.length; i += size) {
      out.push(...await Promise.all(items.slice(i, i + size).map(job)));
    }
    return out;
  }

  // A team's most recent event that ended before `beforeDate` (official events, plus offseason if allowed).
  function latestBefore(events, skipKey, beforeDate, allowOffseason) {
    return (events || [])
      .filter(e => e.key !== skipKey && e.event_type !== 100 && (allowOffseason || e.event_type < 99)
                   && (!beforeDate || e.end_date < beforeDate))
      .sort((a, b) => (a.end_date < b.end_date ? 1 : -1))[0] || null;
  }

  // Before an event: each team's latest earlier event THIS season; if none, its last event LAST season.
  async function baseline(teams, info, apiKey, progress) {
    const thisSeason = {}, lastSeason = {};
    let done = 0;
    await inBatches(teams, 6, async t => {
      const ev = latestBefore(await get('/team/' + t.key + '/events/' + info.year + '/simple', apiKey), info.key, info.start_date, false);
      if (ev) thisSeason[t.key] = ev.key;
      else {
        // Prefer the last OFFICIAL event (district, DCMP, Worlds); offseason events often have
        // B-teams, new drivers or modified robots, so use one only if there's nothing else.
        const prevEvents = await get('/team/' + t.key + '/events/' + (info.year - 1) + '/simple', apiKey);
        const prev = latestBefore(prevEvents, null, null, false) || latestBefore(prevEvents, null, null, true);
        if (prev) lastSeason[t.key] = prev.key;
      }
      progress('Finding each team\'s last event… ' + (++done) + ' / ' + teams.length);
    });

    // Stats from this season's earlier events (same game, so the numbers carry over).
    const byEvent = {};
    const thisKeys = [...new Set(Object.values(thisSeason))];
    done = 0;
    await inBatches(thisKeys, 4, async k => {
      const [oprs, coprs, matches] = await Promise.all([
        get('/event/' + k + '/oprs', apiKey), get('/event/' + k + '/coprs', apiKey), get('/event/' + k + '/matches/simple', apiKey),
      ]);
      byEvent[k] = { stats: statsFrom(oprs, coprs), hist: history(matches) };
      progress('Loading stats from earlier events… ' + (++done) + ' / ' + thisKeys.length);
    });
    const stats = { opr: {}, auto_fuel: {}, teleop_fuel: {}, auto_tower: {}, endgame_tower: {}, all: {} };
    const hist = {};
    for (const team in thisSeason) {
      const ev = byEvent[thisSeason[team]];
      if (!ev) continue;
      for (const s in stats) {
        if (s === 'all') {
          for (const name in ev.stats.all) (stats.all[name] = stats.all[name] || {})[team] = ev.stats.all[name][team];
        } else stats[s][team] = ev.stats[s][team];
      }
      hist[team] = ev.hist[team] || [];
    }

    // Last season: only how the team compared to the other teams at that event (a different game).
    const prevStanding = {}; // team -> { pct: 0..100, z: standard score }
    const prevKeys = [...new Set(Object.values(lastSeason))];
    done = 0;
    await inBatches(prevKeys, 4, async k => {
      const oprs = ((await get('/event/' + k + '/oprs', apiKey)) || {}).oprs || {};
      const vals = Object.values(oprs).filter(Number.isFinite);
      if (vals.length >= 6) {
        const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
        const sd = Math.sqrt(vals.reduce((s, v) => s + (v - mean) ** 2, 0) / vals.length) || 1;
        for (const team in lastSeason) {
          if (lastSeason[team] !== k || !Number.isFinite(oprs[team])) continue;
          const below = vals.filter(v => v < oprs[team]).length;
          prevStanding[team] = { pct: Math.round(100 * below / (vals.length - 1)), z: (oprs[team] - mean) / sd };
        }
      }
      progress('Loading last season\'s results… ' + (++done) + ' / ' + prevKeys.length);
    });

    const from = {}, fromSeason = {};
    for (const t in thisSeason) { from[t] = thisSeason[t]; fromSeason[t] = info.year; }
    for (const t in lastSeason) { if (prevStanding[t]) { from[t] = lastSeason[t]; fromSeason[t] = info.year - 1; } }
    return { stats, hist, from, fromSeason, prevStanding };
  }

  // Alliance score in each qualification match, in order, per team.
  function history(matches) {
    const hist = {};
    (matches || [])
      .filter(m => m.comp_level === 'qm' && m.alliances.red.score >= 0 && m.alliances.blue.score >= 0)
      .sort((a, b) => a.match_number - b.match_number)
      .forEach(m => ['red', 'blue'].forEach(c =>
        m.alliances[c].team_keys.forEach(t => (hist[t] = hist[t] || []).push(m.alliances[c].score))));
    return hist;
  }

  // Robot photos teams uploaded to TBA for this season (mostly Imgur). Returns { frcN: url }.
  // Only links that are real pictures (Instagram "post" pages, videos etc. can't be shown on a card).
  const looksLikeImage = u => /\.(jpe?g|png|gif|webp)(\?|$)/i.test(u || '');
  function pickPhoto(media) {
    const imgs = (media || []).filter(m =>
      (m.type === 'imgur' && (m.direct_url || m.foreign_key)) ||
      ((m.type === 'cdphotothread' || m.type === 'instagram-image') && looksLikeImage(m.direct_url)));
    const best = imgs.find(m => m.preferred) || imgs[0];
    if (!best) return null;
    return best.direct_url || ('https://i.imgur.com/' + best.foreign_key + 'h.jpg');
  }
  async function teamPhotos(teams, year, apiKey, progress) {
    const photos = {};
    let done = 0;
    await inBatches(teams, 8, async t => {
      try { photos[t.key] = pickPhoto(await get('/team/' + t.key + '/media/' + year, apiKey)); }
      catch (e) { photos[t.key] = null; } // a missing photo shouldn't stop the whole load
      progress('Looking for robot photos… ' + (++done) + ' / ' + teams.length);
    });
    return photos;
  }

  // options.preEvent = true pretends the event hasn't started (used for testing the pre-event mode).
  async function loadEvent(eventKey, apiKey, progress, options) {
    progress = progress || (() => {});
    options = options || {};
    const key = String(eventKey || '').trim().toLowerCase();
    if (!apiKey && !SERVER) throw new Error('Add the TBA key to js/settings.js first.');
    if (!/^\d{4}[a-z0-9]+$/.test(key)) throw new Error('Event keys look like 2026mrcmp (year + event code).');
    progress('Loading event info…');
    const info = await get('/event/' + key + '/simple', apiKey);
    if (!info) throw new Error('No event called "' + key + '" on The Blue Alliance.');
    progress('Loading teams, rankings and scores…');
    const [teams, rankings, matches, oprs, coprs] = await Promise.all([
      get('/event/' + key + '/teams/simple', apiKey),
      options.preEvent ? null : get('/event/' + key + '/rankings', apiKey),
      options.preEvent ? null : get('/event/' + key + '/matches/simple', apiKey),
      options.preEvent ? null : get('/event/' + key + '/oprs', apiKey),
      options.preEvent ? null : get('/event/' + key + '/coprs', apiKey),
    ]);
    if (!teams || !teams.length) throw new Error('This event has no team list on TBA yet.');

    let stats = statsFrom(oprs, coprs);
    let hist = history(matches);
    let from = {}, fromSeason = {}, prevStanding = {};
    const hasResults = Object.keys(stats.opr).length > 0;
    if (!hasResults) {
      const b = await baseline(teams, info, apiKey, progress);
      stats = b.stats; hist = b.hist; from = b.from; fromSeason = b.fromSeason; prevStanding = b.prevStanding;
    }
    const rk = {};
    ((rankings && rankings.rankings) || []).forEach(r => { rk[r.team_key] = r; });
    const photos = await teamPhotos(teams, info.year, apiKey, progress);

    // EPA from Statbotics (js/statbotics-loader.js). If it can't be reached, everything still works on TBA data.
    let epa = {}, epaError = null;
    if (window.STATBOTICS) {
      progress('Loading EPA from Statbotics…');
      try { epa = await window.STATBOTICS.eventEpa(key, options.statboticsUrl); }
      catch (e) { epa = {}; epaError = e.message; }
    }

    const rows = teams.map(t => {
      const r = rk[t.key];
      const prev = prevStanding[t.key];
      const sb = epa[t.key] || {};
      return {
        team_number: t.team_number,
        team_name: t.nickname || '',
        rank: r ? r.rank : null,
        rs: r && r.sort_orders ? round2(r.sort_orders[0]) : null,
        record: r && r.record ? r.record.wins + '-' + r.record.losses + '-' + r.record.ties : null,
        played: r ? r.matches_played : null,
        opr: round2(stats.opr[t.key]),
        auto_fuel: round2(stats.auto_fuel[t.key]),
        teleop_fuel: round2(stats.teleop_fuel[t.key]),
        auto_tower: round2(stats.auto_tower[t.key]),
        endgame_tower: round2(stats.endgame_tower[t.key]),
        match_points: (hist[t.key] || []).join(';'),
        baseline_from: from[t.key] || null,
        baseline_season: fromSeason[t.key] || null,
        prev_pct: prev ? prev.pct : null,
        prev_z: prev ? round2(prev.z) : null,
        photo_url: photos[t.key] || null,
        coprs: teamBreakdowns(stats.all, t.key),
        epa: sb.epa ?? null,
        epa_auto: sb.auto ?? null,
        epa_teleop: sb.teleop ?? null,
        epa_endgame: sb.endgame ?? null,
        epa_preseason: !!sb.preseason,
      };
    }).sort((a, b) => a.team_number - b.team_number);

    // Website mode only: add our own scouting data to each team. If it can't be loaded,
    // everything still works on TBA + Statbotics data.
    let scoutCount = 0, scoutError = null;
    if (SERVER) {
      progress('Loading our scouting data…');
      try {
        const scout = await scoutData(key);
        rows.forEach(r => { const s = scout[r.team_number]; if (s) { r.scout = s; scoutCount++; } });
      } catch (e) { scoutError = e.message; }
    }

    const nEpa = rows.filter(r => r.epa !== null).length;
    return {
      eventKey: key, name: info.name, year: info.year, kind: 'tba', live: true,
      source: (nEpa ? 'The Blue Alliance + Statbotics' : 'The Blue Alliance') + (scoutCount ? ' + our scouting' : ''),
      stage: hasResults ? 'results' : 'baseline', updated: Date.now(), teams: rows,
      epaCount: nEpa, epaError, scoutCount, scoutError,
    };
  }

  // The scouting fields the app knows how to show. Anything else from the server is ignored.
  // (No driver rating, by decision.)
  const SCOUT_FIELDS = ['auto_fuel_avg', 'teleop_fuel_avg', 'auto_climb_pct', 'max_climb', 'climb_success_pct',
    'defense_rating', 'breakdowns', 'drivetrain', 'fits_under_trench', 'crosses_bump', 'fuel_capacity',
    'primary_role', 'scout_notes'];

  // Our scouting data from the team website: a list of { team_number, ...fields }.
  // Returns { teamNumber: { field: value } }, keeping only fields that have a value.
  async function scoutData(eventKey) {
    let r;
    try { r = await fetch(SERVER + '/scout-data/' + encodeURIComponent(eventKey)); }
    catch (e) { throw new Error('Could not reach the team website for scouting data.'); }
    if (r.status === 404) return {};
    if (!r.ok) throw new Error('The team website returned an error for scouting data (' + r.status + ').');
    const list = await r.json();
    const out = {};
    (Array.isArray(list) ? list : []).forEach(item => {
      const n = Number(item && item.team_number);
      if (!Number.isInteger(n) || n <= 0) return;
      const s = {};
      SCOUT_FIELDS.forEach(f => { if (item[f] !== undefined && item[f] !== null && item[f] !== '') s[f] = item[f]; });
      if (Object.keys(s).length) out[n] = s;
    });
    return out;
  }

  // The season TBA considers current (e.g. 2027 once the new season's data opens), not just today's date.
  async function currentSeason(apiKey) {
    const s = await get('/status', apiKey);
    return (s && s.current_season) || new Date().getFullYear();
  }

  const simple = e => ({ key: e.key, name: e.name, start: e.start_date, end: e.end_date });
  const byStart = (a, b) => (a.start < b.start ? -1 : 1);

  async function listDistrictEvents(year, district, apiKey) {
    const list = await get('/district/' + year + district + '/events/simple', apiKey);
    return (list || []).map(simple).sort(byStart);
  }

  // Every event a team is registered for that season (includes out-of-district events and Worlds).
  async function listTeamEvents(year, teamNumber, apiKey) {
    const list = await get('/team/frc' + teamNumber + '/events/' + year + '/simple', apiKey);
    return (list || []).filter(e => e.event_type !== 100).map(simple).sort(byStart);
  }

  window.TBA = { loadEvent, listDistrictEvents, listTeamEvents, currentSeason, serverMode: !!SERVER };
})();
