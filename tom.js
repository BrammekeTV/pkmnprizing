// Reads a TOM (Tournament Operations Manager) .tdf export and works out the
// order in which players are prized. Pure functions; the page passes in a
// parsed XML document (DOMParser), so this file has no DOM dependencies itself.
(function (global) {
  "use strict";

  // TOM standings categories → our division keys.
  const CATEGORY_KEYS = { 0: "juniors", 1: "seniors", 2: "masters" };
  const ELIMINATION_ROUND_TYPE = "1";
  const OUTCOME = { P1_WIN: "1", P2_WIN: "2", TIE: "3", DOUBLE_LOSS: "4", BYE: "5", UNPLAYED: "0" };

  const text = (node, selector) => node.querySelector(selector)?.textContent.trim() ?? "";

  // Season runs 1 Sept – 31 Aug; season 2027 starts 1 Sept 2026.
  // Juniors: born in (season − 12) or later; Seniors: (season − 16) to (season − 13); Masters: earlier.
  function divisionFromBirthdate(birthdate, startdate) {
    const birthYear = Number.parseInt(birthdate.split("/")[2], 10);
    const [month, , year] = startdate.split("/").map((part) => Number.parseInt(part, 10));
    if (!Number.isInteger(birthYear) || !Number.isInteger(year)) {
      return "masters";
    }
    const season = month >= 9 ? year + 1 : year;
    if (birthYear >= season - 12) {
      return "juniors";
    }
    if (birthYear >= season - 16) {
      return "seniors";
    }
    return "masters";
  }

  function parse(doc) {
    const root = doc.querySelector("tournament");
    if (!root || doc.querySelector("parsererror")) {
      throw new Error("Dit is geen geldig TOM-bestand (.tdf).");
    }

    const startdate = text(root, "data > startdate");
    const players = new Map();
    for (const node of root.querySelectorAll(":scope > players > player")) {
      const id = node.getAttribute("userid");
      players.set(id, {
        id,
        name: `${text(node, "firstname")} ${text(node, "lastname")}`.trim(),
        division: divisionFromBirthdate(text(node, "birthdate"), startdate),
        dropped: Boolean(node.querySelector("dropped")),
      });
    }

    // Standings (when present) are authoritative for division and order.
    const standings = { juniors: [], seniors: [], masters: [] };
    let hasStandings = false;
    for (const pod of root.querySelectorAll(":scope > standings > pod")) {
      const key = CATEGORY_KEYS[pod.getAttribute("category")];
      if (!key) {
        continue;
      }
      const finished = pod.getAttribute("type") === "finished";
      const entries = [...pod.querySelectorAll("player")].map((node) => ({
        id: node.getAttribute("id"),
        place: Number.parseInt(node.getAttribute("place"), 10) || null,
      }));
      for (const entry of entries) {
        const player = players.get(entry.id);
        if (player) {
          player.division = key;
          if (!finished) {
            player.dropped = true;
          }
        }
      }
      if (finished) {
        hasStandings = hasStandings || entries.length > 0;
        standings[key] = entries.sort((a, b) => (a.place ?? 1e9) - (b.place ?? 1e9)).map((entry) => entry.id);
      }
    }

    const rounds = [];
    for (const pod of root.querySelectorAll(":scope > pods > pod")) {
      for (const round of pod.querySelectorAll(":scope > rounds > round")) {
        const elimination = round.getAttribute("type") === ELIMINATION_ROUND_TYPE;
        const number = Number.parseInt(round.getAttribute("number"), 10);
        const matches = [...round.querySelectorAll(":scope > matches > match")].map((match) => ({
          outcome: match.getAttribute("outcome"),
          p1: match.querySelector("player1")?.getAttribute("userid") ?? match.querySelector("player")?.getAttribute("userid"),
          p2: match.querySelector("player2")?.getAttribute("userid") ?? null,
        }));
        rounds.push({ number, elimination, matches });
      }
    }

    const cuts = {};
    for (const node of root.querySelectorAll(":scope > finalsoptions > categorycut")) {
      const key = CATEGORY_KEYS[node.getAttribute("key")];
      if (key) {
        cuts[key] = Number.parseInt(text(node, "cut"), 10) || 0;
      }
    }

    return {
      name: text(root, "data > name"),
      startdate,
      hasTopCutFormat: root.getAttribute("type") === "3",
      players,
      standings,
      hasStandings,
      rounds,
      cuts,
    };
  }

  // Swiss record per player: match points (win 3, tie 1, bye counts as win) and
  // the Play! Pokémon resistance tiebreakers (opponents' win %, min 25%).
  function swissRecords(tournament) {
    const records = new Map();
    const get = (id) => {
      if (!records.has(id)) {
        records.set(id, { wins: 0, losses: 0, ties: 0, byes: 0, opponents: [] });
      }
      return records.get(id);
    };
    let unplayed = 0;

    for (const round of tournament.rounds.filter((item) => !item.elimination)) {
      for (const { outcome, p1, p2 } of round.matches) {
        if (outcome === OUTCOME.UNPLAYED) {
          unplayed += 1;
          continue;
        }
        if (outcome === OUTCOME.BYE || !p2) {
          get(p1).wins += 1;
          get(p1).byes += 1;
          continue;
        }
        const a = get(p1);
        const b = get(p2);
        a.opponents.push(p2);
        b.opponents.push(p1);
        if (outcome === OUTCOME.P1_WIN) {
          a.wins += 1;
          b.losses += 1;
        } else if (outcome === OUTCOME.P2_WIN) {
          b.wins += 1;
          a.losses += 1;
        } else if (outcome === OUTCOME.TIE) {
          a.ties += 1;
          b.ties += 1;
        } else {
          a.losses += 1;
          b.losses += 1;
        }
      }
    }

    const winPct = (id) => {
      const record = get(id);
      const played = record.wins + record.losses + record.ties;
      // A draw counts as half a win, as in TOM's standings report.
      return played === 0 ? 0.25 : Math.max(0.25, (record.wins + record.ties / 2) / played);
    };
    const average = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);

    for (const [id, record] of records) {
      record.points = record.wins * 3 + record.ties;
      record.owp = average(record.opponents.map(winPct));
      record.id = id;
    }
    for (const record of records.values()) {
      record.oowp = average(record.opponents.map((id) => records.get(id).owp));
    }

    return { records, unplayed };
  }

  function compareRecords(a, b) {
    return (b.points - a.points) || (b.owp - a.owp) || (b.oowp - a.oowp);
  }

  // Top cut for one division: who is in it and, once finished, their final order
  // (furthest round reached first, then Swiss seed: handbook 5.5.8).
  function topCut(tournament, division, cut, swissOrder) {
    const inDivision = (id) => tournament.players.get(id)?.division === division;
    const elimRounds = tournament.rounds
      .filter((round) => round.elimination && round.matches.some((match) => inDivision(match.p1)))
      .sort((a, b) => a.number - b.number);

    // Once the top cut has started, its players are the ones in the first bracket round.
    const inCut = elimRounds.length
      ? swissOrder.filter((id) => elimRounds[0].matches.some((match) => match.p1 === id || match.p2 === id))
      : swissOrder.slice(0, cut);
    cut = elimRounds.length ? inCut.length : cut;
    const neededRounds = Math.ceil(Math.log2(Math.max(cut, 1)));

    const reached = new Map(inCut.map((id) => [id, 0]));
    let finished = cut > 1 && elimRounds.length >= neededRounds;
    elimRounds.forEach((round, index) => {
      for (const { outcome, p1, p2 } of round.matches) {
        if (outcome === OUTCOME.UNPLAYED) {
          finished = false;
          continue;
        }
        const winner = outcome === OUTCOME.P2_WIN ? p2 : p1;
        if (reached.has(winner)) {
          reached.set(winner, index + 1);
        }
      }
    });

    const seed = (id) => swissOrder.indexOf(id);
    const order = finished
      ? [...inCut].sort((a, b) => (reached.get(b) - reached.get(a)) || (seed(a) - seed(b)))
      : inCut;
    return { division, cut, players: inCut, finished, started: elimRounds.length > 0, order };
  }

  // Everything the page needs. `groups` comes from prizeCalculator.groupDivisions,
  // `getCupTopCut` decides a cut when TOM has none set yet but the event is a Cup.
  function analyse(tournament, { groups, isCup, getCupTopCut }) {
    const { records, unplayed } = swissRecords(tournament);
    const recordOf = (id) => records.get(id) ?? { points: 0, owp: 0, oowp: 0, wins: 0, losses: 0, ties: 0 };

    const divisions = {};
    for (const key of Object.values(CATEGORY_KEYS)) {
      const members = [...tournament.players.values()].filter((player) => player.division === key);
      const active = members.filter((player) => !player.dropped).map((player) => player.id);
      const fromStandings = tournament.standings[key].filter((id) => active.includes(id));
      const computed = [...active].sort((a, b) => compareRecords(recordOf(a), recordOf(b)));
      // Use TOM's own order when it lists everyone; otherwise our computed Swiss order.
      let swissOrder = fromStandings.length === active.length ? fromStandings : computed;

      let cut = tournament.cuts[key] ?? 0;
      if (!cut && isCup && tournament.hasTopCutFormat) {
        cut = getCupTopCut(members.length);
      }
      cut = Math.min(cut, active.length);
      const top = topCut(tournament, key, cut, computed);
      top.agreesWithTom = fromStandings.length !== active.length || top.finished || top.started
        || fromStandings.slice(0, cut).every((id) => top.players.includes(id));
      if (top.finished || top.started) {
        // TOM's standings put the top cut first; keep its order for the rest.
        swissOrder = [...top.players, ...swissOrder.filter((id) => !top.players.includes(id))];
      }

      divisions[key] = {
        key,
        count: members.length,
        dropped: members.filter((player) => player.dropped).map((player) => player.id),
        swissOrder,
        top,
      };
    }

    const prizeGroups = groups.map((group) => {
      const keys = [group.key, ...group.merged.map((item) => item.key)];
      const rows = [];
      const cutDivision = keys.map((key) => divisions[key]).find((division) => division.top.cut > 0);

      if (cutDivision) {
        const list = cutDivision.top.finished ? cutDivision.top.order : cutDivision.top.players;
        list.forEach((id) => rows.push({ id, division: cutDivision.key, topCut: true, pending: !cutDivision.top.finished }));
      }

      // Merge the remaining players of each division by Swiss record, keeping
      // each division's own order intact.
      const queues = keys.map((key) => divisions[key].swissOrder.filter((id) => !rows.some((row) => row.id === id)));
      while (queues.some((queue) => queue.length)) {
        let best = -1;
        queues.forEach((queue, index) => {
          if (queue.length && (best < 0 || compareRecords(recordOf(queue[0]), recordOf(queues[best][0])) < 0)) {
            best = index;
          }
        });
        const id = queues[best].shift();
        rows.push({ id, division: tournament.players.get(id).division, topCut: false, pending: false });
      }

      for (const key of keys) {
        for (const id of divisions[key].dropped) {
          rows.push({ id, division: key, dropped: true });
        }
      }

      return {
        key: group.key,
        rows: rows.map((row) => {
          const record = recordOf(row.id);
          return {
            ...row,
            name: tournament.players.get(row.id)?.name ?? row.id,
            record: `${record.wins}-${record.losses}-${record.ties}`,
          };
        }),
      };
    });

    const counts = Object.fromEntries(Object.entries(divisions).map(([key, division]) => [key, division.count]));
    return { counts, divisions, prizeGroups, unplayed };
  }

  const api = { parse, analyse, swissRecords, divisionFromBirthdate, CATEGORY_KEYS };
  if (typeof window !== "undefined") {
    global.tomFile = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
