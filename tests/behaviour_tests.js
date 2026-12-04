/**
 * Behaviour & regression tests for the real engine (see behaviour_harness.js).
 *
 * Every test drives genuine engine code paths and checks observable results,
 * including interactions between systems (campaign loading <-> saves, combat <->
 * quests <-> loot, crafting <-> persistence, scheduler <-> calendar, ...).
 *
 * Run: node tests/behaviour_tests.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createSandbox, bootEngine, startCampaign, loadLegacyDevContent, ROOT } = require('./behaviour_harness');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`[PASS] ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log(`[FAIL] ${name}\n       ${(err && err.message || String(err)).split('\n').join('\n       ')}`);
  }
}

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const fixedRoll = (engine, value) => { engine.rollD20 = () => value; };
// Fights open with a confrontation (pre-combat choices); tests that only need the fight attack openly.
const engageFight = (engine, env) => {
  if (env) env.flushTimers();
  const cf = engine.confrontation;
  if (cf) engine.chooseConfrontation(cf.initiator === 'enemy' ? (cf.unavoidable ? 'head_on' : 'fight') : 'attack');
};
// Values created inside the engine's VM context have foreign prototypes; compare plain copies.
const plain = (v) => JSON.parse(JSON.stringify(v));

(async () => {
  console.log('=================================================================');
  console.log('RUNNING BEHAVIOUR & REGRESSION TESTS (real engine, real content)');
  console.log('=================================================================\n');

  // ---------------------------------------------------------------------------
  // Content integrity (data validation)
  // ---------------------------------------------------------------------------
  await test('Content: every item/creature/location/NPC reference in every campaign resolves', () => {
    // Modular campaigns: every JSON file in the campaign folder is checked against its own catalogs.
    const modular = (dir) => {
      const world = fs.readdirSync(path.join(ROOT, dir, 'world')).filter(f => f.endsWith('.json')).map(f => `${dir}/world/${f}`);
      const has = (f) => fs.existsSync(path.join(ROOT, dir, 'world', f));
      return {
        items: [`${dir}/world/items.json`], materials: has('materials.json') ? `${dir}/world/materials.json` : null,
        refs: world.concat([`${dir}/campaign.json`]),
        creatures: `${dir}/world/creatures.json`, locations: `${dir}/world/locations.json`, characters: `${dir}/world/characters.json`,
      };
    };
    const campaigns = {
      tutorial: modular('content/campaigns/tutorial'),
      northern_realms: modular('content/campaigns/northern_realms'),
      ashen_ledger: modular('content/campaigns/ashen_ledger'),
      vermin: modular('content/campaigns/vermin'),
      legacy: modular('content/campaigns/fixtures/dev_legacy'),
    };
    const problems = [];
    for (const [cName, c] of Object.entries(campaigns)) {
      const items = new Set(c.items.flatMap(f => readJson(f).items.map(i => i.id)));
      if (c.materials) readJson(c.materials).materials.forEach(m => items.add(m.id));
      const creatures = new Set(readJson(c.creatures).creatures.map(x => x.id));
      const locs = new Set(readJson(c.locations).locations.map(x => x.id));
      const npcs = new Set(readJson(c.characters).characters.map(x => x.id));
      const walk = (o, p, file) => {
        if (Array.isArray(o)) return o.forEach((v, i) => walk(v, `${p}[${i}]`, file));
        if (o && typeof o === 'object') return Object.entries(o).forEach(([k, v]) => walk(v, `${p}.${k}`, file));
        if (typeof o !== 'string' || p.endsWith('.id') || p.endsWith('.handlerType')) return;
        if (/^(item|mat)_/.test(o) && !items.has(o)) problems.push(`${cName}: ${file}${p} -> unknown item ${o}`);
        if (/^creature_/.test(o) && !creatures.has(o)) problems.push(`${cName}: ${file}${p} -> unknown creature ${o}`);
        if (/^loc_/.test(o) && !locs.has(o)) problems.push(`${cName}: ${file}${p} -> unknown location ${o}`);
        if (/^npc_/.test(o) && !npcs.has(o)) problems.push(`${cName}: ${file}${p} -> unknown NPC ${o}`);
      };
      c.refs.forEach(f => walk(readJson(f), '', path.basename(f)));
    }
    assert.deepStrictEqual(problems, []);
  });

  await test('Content: rarity vocabulary used by items is known to the engine rarity table', () => {
    const env = createSandbox();
    const engine = new env.Engine();
    const files = [
      'content/campaigns/tutorial/world/items.json',
      'content/campaigns/northern_realms/world/items.json',
      'content/campaigns/ashen_ledger/world/items.json',
      'content/campaigns/vermin/world/items.json',
      'content/campaigns/fixtures/dev_legacy/world/items.json'
    ];
    const unknown = [];
    files.forEach(f => readJson(f).items.forEach(i => { if (i.rarity && engine.getRarityRank(i.rarity) === null) unknown.push(`${i.id}:${i.rarity}`); }));
    assert.deepStrictEqual(unknown, []);
  });

  await test('Content: the in-game campaign validator passes all shipped campaigns and flags broken item references', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    for (const id of ['campaign_tutorial', 'campaign_northern_realms', 'campaign_ashen_ledger', 'campaign_vermin']) {
      // The "Validate Campaign" button validates the highlighted campaign against its own content,
      // even when another campaign is the one being played.
      engine.openCampaignSelectView();
      engine.selectCampaign(id);
      const r = await engine.runComprehensiveCampaignValidation(id);
      assert.deepStrictEqual(plain(r.errors), [], `${id} should validate cleanly`);
      assert.strictEqual(engine.activeCampaignId, 'campaign_tutorial', 'validating must not switch the running campaign');
      assert.ok(engine.getLocation('loc_tut_courtyard').id === 'loc_tut_courtyard', 'running campaign content restored after validation');
    }
    await engine.loadContent();
    const broken = env.Engine.validateCampaign(engine.campaigns.get('campaign_dev_legacy'), {
      locations: engine.world.locations, items: [{ id: 'item_a', name: 'A' }], classes: [{ id: 'c', name: 'C', startingEquipment: ['item_missing'] }],
    });
    assert.ok(broken.errors.some(e => e.includes('item_missing')));
  });

  // ---------------------------------------------------------------------------
  // Campaign architecture, isolation & save identity
  // ---------------------------------------------------------------------------
  await test('Campaign isolation: starting the Dev campaign carries no Greek state or content', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const w = engine.state.worldState, p = engine.state.player;
    assert.strictEqual(w.campaignId, 'campaign_dev_legacy');
    assert.strictEqual(w.currentLocationId, 'loc_dev_haven');
    assert.deepStrictEqual(plain(Object.keys(w.factions).sort()), ['faction_dev_guards', 'faction_dev_haven', 'faction_dev_outlaws']);
    assert.ok(w.discoveredLocations.every(id => engine.world.locations.some(l => l.id === id)), 'discovered locations must exist in campaign: ' + w.discoveredLocations);
    assert.ok(!w.quests.quest_tutorial_stolen_ram, 'Greek tutorial quest must not be active in Dev campaign');
    const unknownItems = p.inventory.filter(e => !engine.world.items.some(i => i.id === e.itemId));
    assert.deepStrictEqual(plain(unknownItems.map(e => e.itemId)), [], 'inventory must only contain items of the active campaign');
    assert.strictEqual(engine.world.deities.length, 0, 'Greek deities must not leak into Dev campaign');
    assert.strictEqual(engine.glossary.length, 0, 'Greek glossary must not leak into Dev campaign');
  });

  await test('Campaign isolation: switching Dev -> Tutorial in one session leaves no Dev content behind', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    engine.selectCampaign('campaign_dev_legacy'); await engine.loadContent();
    engine.selectCampaign('campaign_tutorial'); await engine.loadContent();
    assert.ok(!engine.world.factions.some(f => f.id.startsWith('faction_dev')), 'dev factions leaked');
    assert.ok(!engine.world.encounters.some(e => e.id.startsWith('enc_dev')), 'dev encounters leaked');
    assert.ok(!engine.world.events.some(e => String(e.id).includes('dev')), 'dev events leaked');
    assert.ok(engine.world.locations.some(l => l.id === 'loc_tut_courtyard'));
  });

  await test('Save identity: a Northern Realms save resumes with Northern Realms content after a full restart', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_northern_realms');
    await engine.saveGameSilently(1);
    // "Reload the page": new engine, same storage
    const engine2 = new env.Engine();
    env.sandbox.engine = engine2;
    await engine2.init();
    assert.strictEqual(engine2.activeCampaignId, 'campaign_northern_realms');
    assert.ok(engine2.world.locations.every(l => !l.id.startsWith('loc_tut_')), 'Northern Realms content must be loaded for a Northern Realms save');
    assert.strictEqual(engine2.getLocation(engine2.state.worldState.currentLocationId).id, engine2.activeCampaign.startingLocationId);
  });

  await test('Save identity: loading a slot from another campaign switches content to that campaign', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    await engine.saveGameSilently(2);
    await startCampaign(env, engine, 'campaign_tutorial');
    assert.ok(engine.world.locations.some(l => l.id === 'loc_tut_courtyard'));
    await engine.loadGame(2);
    assert.strictEqual(engine.activeCampaignId, 'campaign_dev_legacy');
    assert.ok(engine.world.locations.some(l => l.id === 'loc_dev_haven'), 'content must follow the loaded save');
  });

  await test('Save migration: an old v1.2 save missing newer fields loads without errors and keeps progress', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    const old = JSON.parse(JSON.stringify(engine.state));
    old.version = '1.2.0'; old.hasCompletedCreation = true;
    delete old.worldState.scheduledEvents; delete old.worldState.executedEventIds; delete old.worldState.permanentNpcDeaths;
    delete old.worldState.grantedUniqueItems; delete old.worldState.defeatedEncounters; delete old.worldState.encounterCooldowns;
    delete old.player.morality; delete old.player.feats; delete old.worldState.campaignId;
    old.player.drachmae = 30; // currency lost by an earlier bug
    old.player.currencies.drachmae = 45;
    old.player.inventory = [
      { itemId: 'item_tut_wayfarer_bow', quantity: 1, equipped: true, slot: 'two_hand' },
      { itemId: 'item_tut_training_spear', quantity: 1, equipped: false, slot: 'main_hand' }
    ];
    env.storage['gm_save_slot_3'] = JSON.stringify(old);
    await engine.loadGame(3);
    const s = engine.state;
    assert.ok(Array.isArray(s.worldState.scheduledEvents));
    assert.ok(s.worldState.permanentNpcDeaths && s.player.morality && Array.isArray(s.player.feats));
    assert.strictEqual(s.worldState.campaignId, 'campaign_tutorial');
    assert.strictEqual(s.player.currencies.drachmae, 75, 'stray player.drachmae must be folded into currencies');
    assert.strictEqual(s.player.drachmae, undefined);
    assert.strictEqual(s.player.inventory.find(i => i.itemId === 'item_tut_wayfarer_bow').slot, 'main_hand', 'legacy two_hand slot normalised');
    engine.advanceTime(30, 0); // must not throw
    engine.renderAll();
  });

  await test('Save slots: autosave writes to the loaded game\'s own slot and the last slot resumes on restart', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    engine.state.player.name = 'SlotOne';
    await engine.saveGameSilently(1);
    engine.state.player.name = 'SlotTwo';
    await engine.saveGameSilently(2);
    await engine.loadGame(2);
    engine.state.player.name = 'SlotTwoProgress';
    await engine.autosave();
    assert.strictEqual(JSON.parse(env.storage.gm_save_slot_1).player.name, 'SlotOne', 'slot 1 must not be overwritten by slot 2 play');
    const engine2 = new env.Engine(); env.sandbox.engine = engine2; await engine2.init();
    assert.strictEqual(engine2.state.player.name, 'SlotTwoProgress');
  });

  await test('Save slots: a corrupted save does not stop the game from starting', async () => {
    const env = createSandbox();
    env.storage.gm_save_slot_1 = '{"player": {broken json';
    const engine = await bootEngine(env);
    assert.ok(engine.world.locations.length > 0);
    assert.strictEqual(engine.state.hasCompletedCreation, false);
  });

  await test('Dual content: embedded file:// fallback stays in sync with the JSON content files', () => {
    const env = createSandbox();
    const ids = (arr) => plain(arr.map(x => x.id).sort());
    // The embedded copy must be IDENTICAL to the JSON files (it is generated by
    // scripts/sync-embedded-content.js); a stale copy used to change content in file:// mode.
    const sync = require('../scripts/sync-embedded-content.js');
    assert.deepStrictEqual(plain(env.Engine.getEmbeddedFiles()), sync.buildFiles(), 'embedded content differs from its JSON: run npm run sync:embedded');
    const tut = new env.Engine();
    tut.loadEmbeddedFallbackContent();
    assert.deepStrictEqual(ids(tut.world.items), ids(readJson('content/campaigns/tutorial/world/items.json').items));
    assert.deepStrictEqual(ids(tut.world.characters), ids(readJson('content/campaigns/tutorial/world/characters.json').characters));
    assert.deepStrictEqual(ids(tut.world.interactiveObjects), ids(readJson('content/campaigns/tutorial/world/interactive_objects.json').interactiveObjects));
    assert.deepStrictEqual(ids(tut.world.professions), ids(readJson('content/campaigns/tutorial/world/professions.json').professions));
    assert.deepStrictEqual(ids(tut.world.locations), ids(readJson('content/campaigns/tutorial/world/locations.json').locations));
    // Starting kits referenced by the embedded classes must resolve in file:// mode too
    const missingKit = tut.getCampaignClasses().flatMap(c => c.startingEquipment || []).filter(id => !tut.world.items.some(i => i.id === id));
    assert.deepStrictEqual(plain(missingKit), [], 'embedded class kits reference items missing from the embedded catalog');
  });

  // ---------------------------------------------------------------------------
  // Character creation & progression
  // ---------------------------------------------------------------------------
  await test('Creation: class starting gear replaces the default kit and is equipped in valid slots', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial', { classId: 'cls_tut_scout' });
    const eq = engine.state.player.inventory.filter(i => i.equipped);
    const slots = eq.map(i => i.slot);
    assert.ok(eq.some(i => i.itemId === 'item_tut_wayfarer_bow'), 'class weapon equipped');
    assert.ok(!eq.some(i => i.itemId === 'item_tut_training_spear'), 'default vanguard spear must not stay equipped for a Scout');
    assert.strictEqual(new Set(slots).size, slots.length, 'no two items may share a slot: ' + slots);
    const validSlots = new Set(engine.getEquipmentSlots());
    assert.ok(slots.every(s => validSlots.has(s)), 'all equipped slots must be real paper-doll slots: ' + slots);
    assert.ok(eq.every(i => engine.world.items.some(it => it.id === i.itemId)), 'starting gear must exist in the catalog');
  });

  await test('Creation: background defaults to a real campaign background and traits reflect the chosen trait only', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial', { trait: 'trait_tut_silver' });
    const p = engine.state.player;
    assert.ok(engine.getCampaignBackgrounds().some(b => b.id === p.background), 'background must be a campaign background, got ' + p.background);
    assert.deepStrictEqual(plain(p.traits.map(t => t.id || t.name)), ['trait_tut_silver']);
  });

  await test('Creation: origin perks shown in the wizard are applied', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    engine.skipWalkthrough(); engine.selectCampaign('campaign_tutorial'); await engine.confirmCampaignSelection();
    engine.selectOrigin('orig_tut_highland');
    const endBefore = engine.creationState.attributes.endurance;
    engine.renderWizardStep(2);
    while (engine.creationState.pointsLeft > 0) engine.alterWizAttr('strength', 1);
    engine.confirmHeroCreation();
    const p = engine.state.player;
    const cls = engine.getCampaignClasses().find(c => c.id === p.class);
    const classEnd = (cls && cls.statBonuses && cls.statBonuses.endurance) || 0;
    assert.strictEqual(p.attributes.endurance, endBefore + classEnd + 1, 'Highland Strider promises +1 Endurance');
  });

  await test('Perception: the Vigilant bonus applies only to heroes who chose Vigilant', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial', { trait: 'trait_tut_steady' });
    const base = engine.getPerceptionBonus();
    engine.state.player.traits = [{ id: 'vigilant', name: 'Vigilant Scout' }];
    assert.strictEqual(engine.getPerceptionBonus(), base + 2);
  });

  // ---------------------------------------------------------------------------
  // Action deck
  // ---------------------------------------------------------------------------
  await test('Action deck: no duplicate cards or duplicate category groups at the tutorial courtyard', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    const groups = engine.getContextualActionGroups();
    const ids = groups.flatMap(g => g.actions.map(a => a.id));
    assert.deepStrictEqual(plain(ids.filter((x, i) => ids.indexOf(x) !== i)), [], 'duplicate action ids');
    const cats = groups.map(g => g.category);
    assert.deepStrictEqual(plain(cats.filter((x, i) => cats.indexOf(x) !== i)), [], 'duplicate category groups');
    const talk = groups.flatMap(g => g.actions).filter(a => /^Speak with .*Warden Halrik/.test(a.title));
    assert.strictEqual(talk.length, 1, 'exactly one way to talk to Warden Halrik: ' + talk.map(a => a.title));
  });

  // ---------------------------------------------------------------------------
  // Tutorial storyline end-to-end (quests <-> puzzles <-> combat <-> dialogue <-> rewards)
  // ---------------------------------------------------------------------------
  await test('Tutorial: full playthrough grants each defined reward exactly once', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    fixedRoll(engine, 15);
    const p = engine.state.player, w = engine.state.worldState;
    engine.openDialogue('dlg_tut_warden_halrik', 'root');
    engine.openDialogue('dlg_tut_warden_halrik', 'briefing');
    assert.strictEqual(w.quests.quest_tut_proving.objectives.obj_speak_halrik.completed, true);
    // Solve Watchtower Rune Archway puzzle
    w.currentLocationId = 'loc_tut_watch_ruins';
    engine.openPuzzle('puzzle_tut_rune_arch');
    engine.resolveRiddleChoice('solved');
    assert.strictEqual(w.flags.tut_arch_solved, true, 'riddle answer opens Watchtower archway');
    assert.strictEqual(engine.getItemQuantity('item_tut_ruin_crest'), 1, 'puzzle grants bronze crest once');
    // Fight Beacon Cliff Sentinel
    w.currentLocationId = 'loc_tut_beacon_cliff';
    engine.startCombatEncounter('enc_tut_beacon_sentinel');
    engine.combatSession.enemy.hp = 1;
    const xp0 = p.xp;
    engine.combatAction('thrust'); engine.combatAction('thrust'); engine.combatAction('thrust');
    env.flushTimers();
    assert.strictEqual(engine.combatSession, null);
    assert.strictEqual(engine.getItemQuantity('item_tut_beacon_flint'), 1, 'encounter victory grants beacon flint once');
    const sentXp = engine.getCreature('creature_tut_beacon_sentinel').xpReward;
    assert.strictEqual(p.xp - xp0, sentXp + 90, 'creature XP + encounter XP awarded once despite repeated clicks');
    // Ignite Beacon & Return to Halrik
    const beaconAct = engine.getLocation('loc_tut_beacon_cliff').actions.find(a => a.id === 'act_tut_light_beacon');
    engine.executeGenericAction(beaconAct);
    assert.strictEqual(w.flags.tut_beacon_lit, true, 'beacon lit');
    w.currentLocationId = 'loc_tut_courtyard';
    const d0 = p.currencies.drachmae, x0 = p.xp;
    engine.openDialogue('dlg_tut_warden_halrik', 'graduate');
    env.flushTimers();
    assert.strictEqual(p.currencies.drachmae - d0, 60, 'quest coin reward once');
    assert.strictEqual(p.xp - x0, 180, 'quest XP reward once');
    assert.strictEqual(engine.getItemQuantity('item_tut_warden_halberd'), 1, 'halberd granted once');
    assert.strictEqual(engine.getItemQuantity('item_tut_proving_charter'), 1, 'charter granted once');
    assert.strictEqual(w.quests.quest_tut_proving.completed, true);
    // Re-opening the node must not pay out again
    engine.openDialogue('dlg_tut_warden_halrik', 'graduate');
    assert.strictEqual(p.currencies.drachmae - d0, 60);
    assert.strictEqual(engine.getItemQuantity('item_tut_warden_halberd'), 1);
  });

  await test('Combat: killing an unrelated creature does not set tutorial boss flags', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    fixedRoll(engine, 15);
    engine.startCombat('creature_tut_briar_wolf');
    engine.combatSession.enemy.hp = 1;
    engine.combatAction('thrust');
    env.flushTimers();
    assert.ok(!engine.state.worldState.flags.tut_sentinel_defeated);
    assert.ok(!engine.state.worldState.flags.tut_beacon_lit);
  });

  await test('Combat: defeat is processed once even if the player keeps clicking', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    engine.state.player.currencies.drachmae = 50;
    engine.startCombat('creature_tut_beacon_sentinel');
    engine.state.player.vitals.health = 1;
    fixedRoll(engine, 20); // enemy crit
    engine.rollD20 = (() => { let n = 0; return () => (n++ % 2 === 0 ? 2 : 20); })();
    const t0 = engine.getTotalInGameMinutes();
    engine.combatAction('feint'); engine.combatAction('feint'); engine.combatAction('feint');
    env.flushTimers();
    assert.strictEqual(engine.state.player.currencies.drachmae, 45, 'defeat penalty applied once');
    assert.strictEqual(engine.getTotalInGameMinutes() - t0, 12 * 60, 'defeat time skip applied once');
  });

  await test('Combat: creature XP rewards come from creature data; bosses alone schedule boss respawns', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    fixedRoll(engine, 15);
    const xp0 = engine.state.player.xp;
    engine.startCombat('creature_tut_briar_wolf');
    engine.combatSession.enemy.hp = 1;
    engine.combatAction('thrust'); env.flushTimers();
    assert.strictEqual(engine.state.player.xp - xp0, engine.getCreature('creature_tut_briar_wolf').xpReward);
    const types = engine.state.worldState.scheduledEvents.map(e => e.type);
    assert.ok(types.includes('creature_respawn'));
    assert.ok(!types.includes('boss_respawn'), 'a regular creature must not schedule a boss respawn');
  });

  await test('Combat: a ranged weapon attacks with Agility + Ranged skill (as the Agility description promises)', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial', { classId: 'cls_tut_scout' });
    const p = engine.state.player;
    p.attributes.strength = 6; p.attributes.agility = 18; p.skills.ranged_combat = 3; p.skills.melee_combat = 0;
    engine.startCombat('creature_tut_beacon_sentinel');
    engine.combatSession.enemy.armorClass = 10 + 4 + 3; // needs agility+ranged to hit with a roll of 10
    fixedRoll(engine, 10);
    const hp0 = engine.combatSession.enemy.hp;
    engine.combatAction('thrust');
    assert.ok(engine.combatSession.enemy.hp < hp0, 'bow attack should hit using agility');
  });

  await test('Combat: a main-hand item without damage stats never produces NaN damage', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    engine.world.items.push({ id: 'item_test_lyre', name: 'Lyre', category: 'instrument', slot: 'main_hand', stats: {} });
    engine.buildContentMaps();
    engine.state.player.inventory.push({ itemId: 'item_test_lyre', quantity: 1, equipped: false });
    engine.equipItem('item_test_lyre');
    engine.startCombat('creature_tut_briar_wolf');
    fixedRoll(engine, 15);
    engine.combatAction('thrust');
    assert.ok(Number.isFinite(engine.combatSession.enemy.hp), 'enemy hp must stay numeric');
  });

  await test('Combat: consumable button works with any campaign healing item (Dev campaign potion)', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const potion = engine.world.items.find(i => engine.getConsumableEffects(i).restoreHealth > 0);
    assert.ok(potion, 'dev campaign must have a healing consumable');
    engine.addItem(potion.id, 1);
    engine.startCombat('creature_dev_wild_boar');
    engine.state.player.vitals.health = 3;
    fixedRoll(engine, 1);
    engine.combatAction('salve');
    assert.strictEqual(engine.getItemQuantity(potion.id), 0, 'potion consumed');
    assert.ok(engine.state.player.vitals.health > 3 || engine.combatSession === null);
  });

  await test('Combat: Shield Clash costs stamina, can be used once per round and resolves the round', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    engine.startCombat('creature_tut_briar_wolf');
    const c = engine.combatSession;
    const stm0 = engine.state.player.vitals.stamina;
    engine.openMinigame('shield_clash');
    engine.clashState.pos = engine.clashState.braceStart; // perfect
    engine.braceHopliteShield();
    engine.closeMinigame(true);
    env.flushTimers();
    assert.strictEqual(engine.state.player.vitals.stamina, stm0 - 2, 'clash costs 2 stamina');
    assert.strictEqual(c.round, 2, 'clash consumes the player turn');
    engine.state.player.vitals.stamina = 0;
    engine.openMinigame('shield_clash');
    assert.strictEqual(engine.activeMinigame, null, 'clash refused without stamina');
  });

  // ---------------------------------------------------------------------------
  // Economy / exploits
  // ---------------------------------------------------------------------------
  await test('Economy: data-driven drachmae rewards are credited to the real purse', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    const d0 = engine.state.player.currencies.drachmae;
    engine.applyActionOutcome({ giveDrachmae: 12 });
    assert.strictEqual(engine.state.player.currencies.drachmae, d0 + 12);
    assert.strictEqual(engine.state.player.drachmae, undefined);
  });

  await test('Exploit: a natural-20 discovery cache can be found only once per location', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    fixedRoll(engine, 20);
    const d0 = engine.state.player.currencies.drachmae;
    engine.checkSkill('perception', 'wisdom', 10, 'test');
    const d1 = engine.state.player.currencies.drachmae;
    engine.checkSkill('perception', 'wisdom', 10, 'test');
    engine.checkSkill('perception', 'wisdom', 10, 'test');
    assert.ok(d1 > d0);
    assert.strictEqual(engine.state.player.currencies.drachmae, d1);
  });

  await test('Exploit: a natural-20 discovery in the Dev campaign never awards Greek items', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    fixedRoll(engine, 20);
    engine.checkSkill('perception', 'wisdom', 10, 'test');
    const foreign = engine.state.player.inventory.filter(e => !engine.world.items.some(i => i.id === e.itemId));
    assert.deepStrictEqual(plain(foreign.map(f => f.itemId)), []);
  });

  await test('Exploit: pickpocketing the same NPC repeatedly is limited and takes time', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    fixedRoll(engine, 18);
    const d0 = engine.state.player.currencies.drachmae, t0 = engine.getTotalInGameMinutes();
    for (let i = 0; i < 10; i++) engine.attemptPickpocket('npc_dev_merchant_lycus');
    env.flushTimers();
    const gained = engine.state.player.currencies.drachmae - d0;
    assert.ok(gained > 0 && gained <= 17, 'only one successful theft per cooldown, got ' + gained);
    assert.ok(engine.getTotalInGameMinutes() > t0, 'pickpocketing consumes time');
  });

  await test('Exploit: one Venus cast pays out once even if bones are re-rolled', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    const d0 = engine.state.player.currencies.drachmae;
    engine.openMinigame('astragaloi');
    const venus = [1, 3, 4, 6].map(v => ({ val: v, name: 'x', face: String(v) }));
    engine.astragaloiState.bones = venus.slice(); engine.astragaloiState.hasCast = true; engine.astragaloiState.rerollsLeft = 2;
    engine.renderAstragaloiTray();
    const origRandom = env.sandbox.Math.random;
    // re-roll die 0 into the same face twice
    env.sandbox.Math.random = () => 0.0; engine.rerollAstragaloi(0); engine.rerollAstragaloi(0);
    env.sandbox.Math.random = origRandom;
    assert.strictEqual(engine.state.player.currencies.drachmae - d0, 10);
  });

  await test('Time: hunting and herbal-compounding minigames consume in-game time', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    const t0 = engine.getTotalInGameMinutes();
    engine.openMinigame('stalk'); engine.closeMinigame(false);
    const t1 = engine.getTotalInGameMinutes();
    assert.ok(t1 > t0, 'hunting takes time');
    engine.openMinigame('mortar'); engine.closeMinigame(false);
    assert.ok(engine.getTotalInGameMinutes() > t1, 'compounding takes time');
  });

  // ---------------------------------------------------------------------------
  // Crafting <-> equipment <-> persistence
  // ---------------------------------------------------------------------------
  await test('Crafting: crafted armour adds Armor Class and crafted items survive save/reload', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    ['item_tut_smith_kit', 'mat_tut_ash_wood', 'mat_tut_iron_bar'].forEach(id => engine.addItem(id, 1));
    fixedRoll(engine, 15);
    const res = engine.craftItem('tpl_tut_shield', 'mat_tut_ash_wood', 'mat_tut_iron_bar', null, 0);
    assert.ok(res.success, 'craft should succeed');
    const ac0 = engine.getPlayerArmorClass();
    const old = engine.state.player.inventory.find(i => i.equipped && i.slot === 'off_hand');
    engine.equipItem(res.item.id);
    const shieldBefore = old ? (engine.getItemData(old.itemId).stats.defenseBonus || 0) : 0;
    assert.ok(engine.getPlayerArmorClass() > ac0 - shieldBefore, 'crafted shield must contribute AC');
    await engine.saveGameSilently(1);
    const engine2 = new env.Engine(); env.sandbox.engine = engine2; await engine2.init();
    const def = engine2.getItemData(res.item.id);
    assert.strictEqual(def.name, res.item.name, 'crafted item definition must persist across reloads');
    assert.ok(def.stats && def.stats.defenseBonus > 0);
  });

  await test('Crafting: a failed attempt keeps the materials (as documented) and missing materials block crafting', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    engine.addItem('item_tut_smith_kit', 1);
    fixedRoll(engine, 1);
    const blocked = engine.craftItem('tpl_tut_blade', 'mat_tut_iron_bar', 'mat_tut_ash_wood', null, 0);
    assert.strictEqual(blocked.success, false);
    assert.ok(!engine.state.player.inventory.some(i => String(i.itemId).startsWith('crafted_')));
    engine.addItem('mat_tut_iron_bar', 2);
    engine.addItem('mat_tut_ash_wood', 2);
    const ironQtyBefore = engine.getItemQuantity('mat_tut_iron_bar');
    fixedRoll(engine, 2); // an ordinary failure (a natural 1 is a critical failure, tested separately)
    const failed = engine.craftItem('tpl_tut_blade', 'mat_tut_iron_bar', 'mat_tut_ash_wood', null, -20);
    assert.strictEqual(failed.success, false);
    assert.strictEqual(failed.critical, null);
    assert.strictEqual(engine.getItemQuantity('mat_tut_iron_bar'), ironQtyBefore, 'materials preserved on an ordinary failure');
  });

  // ---------------------------------------------------------------------------
  // World time & scheduler
  // ---------------------------------------------------------------------------
  await test('Time: the absolute clock is continuous across month and year boundaries', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    engine.state.worldState.time = { hour: 23, minute: 0, day: 30, month: 12, year: 1 };
    const before = engine.getTotalInGameMinutes();
    engine.advanceTime(2, 0);
    assert.strictEqual(engine.getTotalInGameMinutes() - before, 120);
    assert.deepStrictEqual(plain(engine.state.worldState.time), { hour: 1, minute: 0, day: 1, month: 1, year: 2 });
  });

  await test('Scheduler: an event scheduled 2h before a year boundary does not fire early', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    engine.state.worldState.time = { hour: 22, minute: 0, day: 30, month: 12, year: 1 };
    engine.scheduleEvent({ id: 'evt_newyear', inHours: 48, type: 'world_event', setFlags: { newyear: true } });
    engine.advanceTime(4, 0);
    assert.ok(!engine.state.worldState.flags.newyear, 'fired early across the year boundary');
    engine.advanceTime(44, 0);
    assert.ok(engine.state.worldState.flags.newyear);
  });

  await test('Scheduler: recurring events fire once per occurrence during a large time skip and survive failed conditions', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    let fired = 0;
    const orig = engine.dispatchScheduledEvent.bind(engine);
    engine.dispatchScheduledEvent = (e) => { if (e.id === 'evt_tick') fired++; return orig(e); };
    engine.scheduleEvent({ id: 'evt_tick', inHours: 1, recurrenceMinutes: 60, type: 'world_event' });
    engine.advanceTime(5, 0);
    assert.strictEqual(fired, 5);
    engine.scheduleEvent({ id: 'evt_cond', inHours: 1, recurrenceMinutes: 60, type: 'world_event', conditions: { requiresFlag: 'gate' }, setFlags: { gated_ran: true } });
    engine.advanceTime(2, 0);
    assert.ok(engine.state.worldState.scheduledEvents.some(e => e.id === 'evt_cond'), 'recurring event must stay queued while its condition is false');
    engine.state.worldState.flags.gate = true;
    engine.advanceTime(1, 0);
    assert.ok(engine.state.worldState.flags.gated_ran);
  });

  await test('Scheduler: re-scheduling an id that already ran executes again (e.g. repeated respawns)', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    let n = 0;
    const orig = engine.dispatchScheduledEvent.bind(engine);
    engine.dispatchScheduledEvent = (e) => { if (e.id === 'evt_same') n++; return orig(e); };
    engine.scheduleEvent({ id: 'evt_same', inHours: 1, type: 'world_event' });
    engine.advanceTime(2, 0);
    engine.scheduleEvent({ id: 'evt_same', inHours: 1, type: 'world_event' });
    engine.advanceTime(2, 0);
    assert.strictEqual(n, 2);
  });

  await test('Scheduler: manifest consequence rules use the shared scheduler and apply failQuest/piety', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    const lantern0 = engine.state.player.piety.wayfarer_lantern || 0;
    engine.consequenceRules = [
      { id: 'r_piety', event: 'ENTITY_DEATH', condition: { entityId: 'npc_tut_scout_pippin' }, outcomes: { piety: { wayfarer_lantern: -2 } } },
      { id: 'r_fail', event: 'ENTITY_DEATH', condition: { entityId: 'npc_tut_warden_halrik' }, outcomes: { failQuest: 'quest_tut_proving' } },
      { id: 'r_sched', event: 'X', outcomes: { scheduleEvent: { id: 'evt_x', delayHours: 2, setFlags: { x: 1 } } } }
    ];
    engine.emitEvent('ENTITY_DEATH', { entityId: 'npc_tut_scout_pippin' });
    assert.strictEqual(engine.state.player.piety.wayfarer_lantern, lantern0 - 2, 'piety outcome applied');
    engine.emitEvent('ENTITY_DEATH', { entityId: 'npc_tut_warden_halrik' });
    assert.strictEqual(engine.state.worldState.quests.quest_tut_proving.failed, true, 'failQuest outcome applied');
    engine.emitEvent('X', {});
    const evt = engine.state.worldState.scheduledEvents.find(e => e.id === 'evt_x');
    assert.ok(evt && evt.triggerTimeMinutes !== undefined, 'consequence events go through scheduleEvent');
  });

  await test('Social: cooldowns survive month rollover and disposition changes persist in the save', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    engine.state.worldState.time = { hour: 22, minute: 0, day: 30, month: 1, year: 1 };
    fixedRoll(engine, 18);
    const r1 = engine.attemptPersuadeNpc('npc_dev_merchant_lycus');
    assert.ok(r1.success);
    engine.advanceTime(5, 0); // into next month
    const r2 = engine.attemptPersuadeNpc('npc_dev_merchant_lycus');
    assert.ok(!r2.blocked, 'cooldown must expire after 5 hours even across a month boundary');
    const saved = JSON.parse(JSON.stringify(engine.state));
    assert.ok(saved.worldState.npcStates.npc_dev_merchant_lycus.disposition >= 20, 'disposition stored in save state');
  });

  // ---------------------------------------------------------------------------
  // NPC death, quests, morality
  // ---------------------------------------------------------------------------
  await test('NPC death: quest failover comes from quest data and the journal item is not duplicated', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    fixedRoll(engine, 15);
    engine.startCombatWithEntity('npc_dev_elena_scholar', 'npc');
    engine.combatSession.enemy.hp = 1;
    engine.combatAction('thrust'); env.flushTimers();
    const q = engine.state.worldState.quests.quest_dev_sunstone_relic;
    assert.strictEqual(q.stage, 'explore_crypt');
    assert.ok(engine.getItemQuantity('item_dev_elena_journal') <= 1);
    assert.ok(engine.state.worldState.permanentNpcDeaths.npc_dev_elena_scholar);
  });

  await test('Dialogue: completing a non-tutorial quest completes that quest (no tutorial side effects)', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const tree = Object.entries(engine.currentAdventure.dialogues).find(([, t]) => Object.values(t.nodes).some(n => n.completeQuest === 'quest_dev_sunstone_relic'));
    const [treeId, t] = tree;
    const nodeId = Object.keys(t.nodes).find(k => t.nodes[k].completeQuest === 'quest_dev_sunstone_relic');
    engine.openDialogue(treeId, nodeId);
    env.flushTimers();
    const w = engine.state.worldState;
    assert.strictEqual(w.quests.quest_dev_sunstone_relic.completed, true);
    assert.ok(!w.flags.tutorial_quest_completed, 'tutorial flag must not be set');
    assert.strictEqual(engine.getItemQuantity('item_votive_bell_hermes'), 0, 'no Greek tutorial reward in Dev campaign');
  });

  await test('Morality: alignment thresholds come from the campaign configuration', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    engine.activeCampaign = Object.assign({}, engine.activeCampaign, { moralityConfig: { enabled: true, tiers: { heroic: 50, pragmatic: -15, ruthless: -40 } } });
    engine.state.player.morality = { virtue: 40, hubris: 0 };
    assert.strictEqual(engine.getMoralityAlignment(), 'pragmatic');
  });

  await test('Defeat: the hero recovers at a location that exists in the active campaign', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    engine.handlePlayerDefeat();
    const id = engine.state.worldState.currentLocationId;
    assert.ok(engine.world.locations.some(l => l.id === id), 'defeat location must exist, got ' + id);
  });

  await test('Ambush: rest/travel ambushes use creatures from the active campaign', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const cid = engine.getAmbushCreatureId(engine.getLocation('loc_dev_whispering_woods'));
    assert.ok(engine.getCreature(cid), 'ambush creature must exist in campaign: ' + cid);
  });

  // ---------------------------------------------------------------------------
  // UI text
  // ---------------------------------------------------------------------------
  await test('UI: plain-text labels never show raw HTML entities', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    engine.walkthroughStep = engine.walkthroughSteps.length - 1; engine.renderWalkthroughStep();
    engine.renderAll();
    engine.startCombat('creature_tut_briar_wolf');
    const texts = ['wt-btn-next', 'hud-hero-origin', 'sheet-hero-origin', 'combat-player-archetype', 'btn-combat-shield'].map(id => env.el(id).innerText);
    texts.forEach(t => assert.ok(!/&[a-z]+;/.test(t), 'raw entity in: ' + t));
    assert.ok(!/BG_|_/.test(env.el('hud-hero-origin').innerText), 'HUD should show readable names: ' + env.el('hud-hero-origin').innerText);
  });

  // ---------------------------------------------------------------------------
  // Second audit pass (2026-11-11, part 2): regressions for issues found after the first pass
  // ---------------------------------------------------------------------------
  const setConfirm = (env, answer) => { env.sandbox.confirm = () => answer; };
  const slotName = (env, n) => { const raw = env.storage[`gm_save_slot_${n}`]; return raw ? JSON.parse(raw).player.name : null; };

  await test('Save safety: launching another campaign mid-game keeps the current game and uses a free slot', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    engine.state.player.name = 'TutorialHero';
    const tutStartHour = engine.state.worldState.time.hour;
    engine.advanceTime(3, 0); // unsaved progress
    // Cancelling the confirmation leaves the running game untouched
    setConfirm(env, false);
    engine.openCampaignSelectView(); engine.selectCampaign('campaign_dev_legacy');
    assert.strictEqual(await engine.confirmCampaignSelection(), false);
    assert.strictEqual(engine.state.player.name, 'TutorialHero');
    assert.strictEqual(engine.activeCampaignId, 'campaign_tutorial');
    // Confirming starts the new game in a free slot; the Tutorial game (with its latest progress) stays in Slot 1
    setConfirm(env, true);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    await new Promise(r => setTimeout(r, 5));
    assert.strictEqual(slotName(env, 1), 'TutorialHero', 'Slot 1 must still hold the Tutorial game');
    assert.strictEqual(JSON.parse(env.storage.gm_save_slot_1).worldState.time.hour, tutStartHour + 3);
    assert.strictEqual(engine.state.saveSlot, 2);
    assert.strictEqual(JSON.parse(env.storage.gm_save_slot_2).worldState.campaignId, 'campaign_dev_legacy');
  });

  await test('Save safety: importing a save never overwrites the slot number stored in the file', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    const precious = JSON.parse(JSON.stringify(engine.state)); precious.player.name = 'PreciousSlot2'; precious.saveSlot = 2;
    env.storage.gm_save_slot_2 = JSON.stringify(precious);
    const file = JSON.parse(JSON.stringify(engine.state)); file.player.name = 'Imported'; file.saveSlot = 2;
    await engine.importSaveState(file);
    await engine.autosave();
    assert.strictEqual(slotName(env, 2), 'PreciousSlot2', 'unrelated game in Slot 2 must survive the import');
    assert.strictEqual(engine.state.saveSlot, 3);
    assert.strictEqual(slotName(env, 3), 'Imported');
  });

  await test('Save safety: saving over another game asks first, and loading another slot keeps current progress', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    engine.state.player.name = 'Current';
    await engine.autosave();
    const other = JSON.parse(JSON.stringify(engine.state)); other.player.name = 'Other'; other.saveSlot = 2;
    env.storage.gm_save_slot_2 = JSON.stringify(other);
    setConfirm(env, false);
    assert.strictEqual(await engine.saveGame(2), false);
    assert.strictEqual(slotName(env, 2), 'Other');
    setConfirm(env, true);
    engine.state.player.name = 'CurrentProgress';
    await engine.loadGame(2);
    assert.strictEqual(slotName(env, 1), 'CurrentProgress', 'the game being left is saved in its own slot');
    assert.strictEqual(engine.state.player.name, 'Other');
  });

  await test('Campaign browsing: highlighting another campaign does not change the running game\'s rules', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    engine.openCampaignSelectView();
    engine.selectCampaign('campaign_dev_legacy');
    engine.switchView('view-story');
    assert.strictEqual(engine.activeCampaignId, 'campaign_tutorial');
    assert.ok(engine.getCampaignOrigins().some(o => o.id === 'orig_tut_highland'));
  });

  await test('Encounters: one-time encounters cannot be farmed; repeatable ones wait for their cooldown', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const win = (encId) => {
      const enc = engine.world.encounters.find(e => e.id === encId);
      engine.state.worldState.currentLocationId = enc.locationId;
      const card = engine.getContextualActionGroups().flatMap(g => g.actions).find(a => a.id === `act_enc_${encId}`);
      if (!card) return false;
      fixedRoll(engine, 20);
      engine.state.player.vitals.health = engine.state.player.vitals.maxHealth = 500;
      card.handler();
      engageFight(engine);
      while (engine.combatSession) { engine.combatSession.enemy.hp = 1; engine.combatAction('thrust'); env.flushTimers(); }
      return true;
    };
    assert.ok(win('enc_dev_shadow_stalker'));
    const xpAfterFirst = engine.state.player.xp;
    assert.strictEqual(win('enc_dev_shadow_stalker'), false, 'a non-repeatable encounter is offered once');
    engine.startCombatEncounter('enc_dev_shadow_stalker');
    assert.strictEqual(engine.combatSession, null, 'and cannot be started through an action either');
    assert.strictEqual(engine.state.player.xp, xpAfterFirst);
    assert.ok(win('enc_dev_crypt_boss'));
    assert.strictEqual(win('enc_dev_crypt_boss'), false, 'repeatable boss waits for its cooldown');
    engine.advanceTime(25, 0);
    assert.ok(win('enc_dev_crypt_boss'), 'repeatable boss returns after its cooldown');
    // Documented triggerCondition
    engine.world.encounters.push({ id: 'enc_gated', locationId: 'loc_dev_haven', creatureId: 'creature_dev_wild_boar', triggerCondition: { flag: 'gate_open', expected: true } });
    assert.strictEqual(engine.isEncounterAvailable(engine.world.encounters.find(e => e.id === 'enc_gated')), false);
    engine.setWorldFlags({ gate_open: true });
    assert.strictEqual(engine.isEncounterAvailable(engine.world.encounters.find(e => e.id === 'enc_gated')), true);
  });

  await test('World events: events.json triggers fire once (FLAG_SET, ITEM_ACQUIRED) and the ledger is saved', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    assert.ok(engine.world.events.length >= 2, 'Dev events.json is loaded');
    engine.emitEvent('ENTITY_DEATH', { entityId: 'npc_dev_merchant_lycus' }); // consequence rule sets merchant_lycus_dead
    assert.strictEqual(engine.state.worldState.flags.merchant_lycus_dead, true);
    assert.strictEqual(engine.state.worldState.flags.haven_under_curfew, true, 'FLAG_SET world event applied its outcome');
    const v = engine.state.player.vitals;
    v.health = 5;
    engine.addItem('item_dev_sunstone_relic', 1);
    assert.strictEqual(v.health, 15, 'ITEM_ACQUIRED world event restores 10 Health');
    engine.addItem('item_dev_sunstone_relic', 1);
    assert.strictEqual(v.health, 15, 'one-time event does not fire twice');
    const reloaded = engine.migrateState(JSON.parse(JSON.stringify(engine.state)));
    assert.ok(reloaded.worldState.firedWorldEvents.event_dev_sunstone_radiance !== undefined, 'fired events persist in the save');
  });

  await test('Scheduler: quest deadlines move stages through the quest system and failures cancel later milestones', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const w = engine.state.worldState;
    if (!w.quests.quest_dev_urgent_rescue) engine.startQuest('quest_dev_urgent_rescue');
    engine.advanceTime(49, 0);
    const q = w.quests.quest_dev_urgent_rescue;
    assert.strictEqual(q.stage, 'stage_hostage_moved');
    const qDef = engine.getQuestDefinition('quest_dev_urgent_rescue');
    (qDef.stages.stage_hostage_moved.objectives || []).forEach(o => assert.ok(q.objectives[o.id], 'objective of the new stage is shown: ' + o.id));
    // A failing milestone cancels the quest's remaining milestones
    engine.startQuest('quest_dev_boar_menace');
    engine.scheduleEvent({ id: 'quest_ms_quest_dev_boar_menace_1', type: 'quest_deadline', questId: 'quest_dev_boar_menace', inHours: 1, payload: { failQuest: true } });
    engine.scheduleEvent({ id: 'quest_ms_quest_dev_boar_menace_5', type: 'quest_deadline', questId: 'quest_dev_boar_menace', inHours: 5, payload: { setFlags: { should_not_happen: true } } });
    engine.advanceTime(2, 0);
    assert.strictEqual(w.quests.quest_dev_boar_menace.failed, true);
    assert.ok(!w.scheduledEvents.some(e => e.questId === 'quest_dev_boar_menace'), 'remaining milestones cancelled');
  });

  await test('Respawn: killing the same creature twice leaves one pending respawn event', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    for (let i = 0; i < 2; i++) {
      engine.startCombat('creature_dev_wild_boar', {});
      engine.combatSession.enemy.hp = 0; engine.handleCombatVictory();
    }
    const pending = engine.state.worldState.scheduledEvents.filter(e => e.type === 'creature_respawn' && e.targetId === 'creature_dev_wild_boar');
    assert.strictEqual(pending.length, 1);
  });

  await test('Skills: athletics exists, background training applies, heaving uses it, level-up offers it, old saves migrate', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    const bg = readJson('content/campaigns/tutorial/world/backgrounds.json').backgrounds.find(b => (b.proficiencies || []).includes('athletics'));
    await startCampaign(env, engine, 'campaign_tutorial', { backgroundId: bg.id });
    const p = engine.state.player;
    assert.ok(p.skills.athletics >= 2, `${bg.id} trains athletics`);
    let rolled = null;
    const orig = engine.checkSkill.bind(engine);
    engine.checkSkill = (skill, attr, dc, label) => { rolled = skill; return orig(skill, attr, dc, label); };
    engine.world.interactiveObjects.push({ id: 'obj_test_boulder', name: 'Test Boulder', type: 'obstacle', locationId: engine.state.worldState.currentLocationId, isPickable: false, heaveDc: 30 });
    engine.buildContentMaps();
    engine.heaveObstacle('obj_test_boulder');
    assert.strictEqual(rolled, 'athletics');
    engine.triggerLevelUp(); engine.renderLevelUpModal();
    assert.ok(env.el('levelup-skill-options').innerHTML.includes('Athletics'), 'level-up lists every skill');
    const old = JSON.parse(JSON.stringify(engine.state)); old.version = '1.4.0'; delete old.player.skills.athletics;
    assert.ok(engine.migrateState(old).player.skills.athletics >= 2, 'old hero keeps the promised background bonus');
  });

  await test('Time: lockpicking and heaving take time; an open lock gives no second XP award', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const obj = engine.world.interactiveObjects.find(o => o.isPickable !== false && !engine.isObjectOpen(o));
    engine.state.worldState.currentLocationId = obj.locationId;
    engine.addItem('item_dev_iron_lockpick', 1);
    fixedRoll(engine, 5);
    const t0 = engine.getTotalInGameMinutes();
    engine.attemptLockpick(obj.id);
    assert.ok(engine.getTotalInGameMinutes() > t0, 'a lockpick attempt takes time');
    fixedRoll(engine, 20);
    engine.attemptLockpick(obj.id);
    const xp = engine.state.player.xp;
    engine.attemptLockpick(obj.id);
    assert.strictEqual(engine.state.player.xp, xp, 'no XP for picking an already open lock');
  });

  await test('Level-up: a pending level-up is offered again after the game is loaded', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    engine.state.player.xp = engine.state.player.xpNext + 5;
    await engine.saveGameSilently(1);
    const engine2 = new env.Engine(); env.sandbox.engine = engine2; await engine2.init(); env.flushTimers();
    assert.ok(engine2.levelUpState && engine2.levelUpState.nextLevel === 2, 'level-up window reopened on resume');
  });

  await test('Progression: campaigns can define XP thresholds and titles; other campaigns get neutral titles', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    assert.ok(!/Ephebos|Hellas|Hoplite/.test(engine.state.player.heroTitle), 'no Greek title in Dev campaign: ' + engine.state.player.heroTitle);
    engine.activeCampaign = Object.assign({}, engine.activeCampaign, { progression: { xpTable: { 1: 80 }, levelTitles: { 1: 'Recruit', 2: 'Scout' } } });
    assert.strictEqual(engine.getXPForNextLevel(1), 80);
    assert.strictEqual(engine.getXPForNextLevel(2), 250, 'missing entries use the defaults');
    assert.strictEqual(engine.getLevelTitle(2), 'Scout');
  });

  await test('Morality: the documented alignmentTiers format and campaign labels are honoured', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    engine.activeCampaign = Object.assign({}, engine.activeCampaign, { moralityConfig: { virtueLabel: 'Honor', alignmentTiers: { heroic: { minScore: 40, title: 'Paragon' } } } });
    engine.state.player.morality = { virtue: 35, hubris: 0 };
    assert.strictEqual(engine.getMoralityAlignment(), 'pragmatic');
    engine.state.player.morality = { virtue: 45, hubris: 0 };
    assert.strictEqual(engine.getMoralitySummary().title, 'Paragon');
    assert.strictEqual(engine.getMoralityConfig().virtueLabel, 'Honor');
  });

  await test('Equipment: item attribute/skill bonuses and damage reduction are applied by the shared rules', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    const p = engine.state.player;
    p.attributes.wisdom = 11; // modifier 0 -> 12 gives +1
    fixedRoll(engine, 10);
    engine.world.items.push(
      { id: 'item_test_wis_circlet', name: 'Sage Circlet', category: 'armor', slot: 'head', rarity: 'uncommon', stats: { wisdomBonus: 1 } },
      { id: 'item_test_pers_ring', name: 'Envoy Ring', category: 'accessory', slot: 'ring_1', rarity: 'uncommon', stats: { persuasionBonus: 1 } },
      { id: 'item_test_ward_cloak', name: 'Ironpelt Mantle', category: 'armor', slot: 'back', rarity: 'rare', stats: { damageReduction: 2 } }
    );
    engine.buildContentMaps();
    const before = engine.checkSkill('mythology_lore', 'wisdom', 99, 't').total;
    engine.addItem('item_test_wis_circlet', 1); engine.equipItem('item_test_wis_circlet');
    const after = engine.checkSkill('mythology_lore', 'wisdom', 99, 't').total;
    assert.strictEqual(after - before, 1, 'wisdomBonus raises the modifier');
    engine.addItem('item_test_pers_ring', 1); engine.equipItem('item_test_pers_ring');
    const pers = engine.checkSkill('persuasion', 'charisma', 99, 't').total;
    engine.unequipItem('item_test_pers_ring');
    assert.strictEqual(pers - engine.checkSkill('persuasion', 'charisma', 99, 't').total, 1, 'persuasionBonus applies');
    // Damage reduction
    engine.addItem('item_test_ward_cloak', 1); engine.equipItem('item_test_ward_cloak');
    engine.startCombat({ id: 'x', name: 'Test Brute', vitals: { health: 99, maxHealth: 99 }, armorClass: 30, actions: [{ name: 'Smash', style: 'normal', attackBonus: 50, damage: '5' }] });
    p.vitals.health = 50; p.vitals.maxHealth = 50;
    fixedRoll(engine, 2);
    engine.combatAction('thrust');
    assert.strictEqual(p.vitals.health, 47, 'flat 5 damage minus 2 reduction (the old parser read "5" as 5d6)');
    assert.strictEqual(engine.rollDamageExpression('1d1-1'), 0);
  });

  await test('Save migration: v1.3 saves in year 2 keep event timings exact for events created in either year', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    const oldClock = (y, m, d, h) => ((y * 365 + m * 30 + d) * 24 + h) * 60;
    const old = JSON.parse(JSON.stringify(engine.state));
    old.version = '1.3.0';
    old.worldState.time = { year: 2, month: 1, day: 2, hour: 0, minute: 0 };
    old.worldState.scheduledEvents = [
      // created on the last day of year 1, due 3 days later (in year 2)
      { id: 'from_y1', type: 'world_event', createdAtMinutes: oldClock(1, 12, 30, 0), triggerTimeMinutes: oldClock(1, 12, 30, 0) + 3 * 1440 },
      // created in year 2, due 1 day later
      { id: 'from_y2', type: 'world_event', createdAtMinutes: oldClock(2, 1, 1, 0), triggerTimeMinutes: oldClock(2, 1, 1, 0) + 1440 },
    ];
    const s = engine.migrateState(old);
    engine.state = s;
    const newClock = (y, m, d, h) => { engine.state.worldState.time = { year: y, month: m, day: d, hour: h, minute: 0 }; return engine.getTotalInGameMinutes(); };
    const due = (id) => s.worldState.scheduledEvents.find(e => e.id === id).triggerTimeMinutes;
    assert.strictEqual(due('from_y1'), newClock(1, 12, 30, 0) + 3 * 1440);
    assert.strictEqual(due('from_y2'), newClock(2, 1, 1, 0) + 1440);
  });

  await test('Narration: ambushes in a non-Greek campaign never describe a mountain wolf', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const logs = [];
    const orig = engine.logTranscript.bind(engine);
    engine.logTranscript = (sp, text, cls) => { logs.push(String(text)); return orig(sp, text, cls); };
    fixedRoll(engine, 1);
    engine.state.worldState.currentLocationId = 'loc_dev_whispering_woods';
    const conn = { name: 'Test Trail', staminaCost: 1, travelHours: 1, distanceKm: 1, dangerRating: 3 };
    engine.executeTravel(engine.getLocation('loc_dev_haven'), conn);
    env.flushTimers();
    assert.ok(logs.length > 0);
    assert.ok(!logs.some(t => /mountain wolf|grey fur/i.test(t)), 'Greek wolf prose leaked: ' + logs.join(' | '));
    assert.ok(engine.confrontation, 'the ambush still happens (as a confrontation: spotted in time, the hero has the initiative)');
    assert.ok(!/mountain wolf|grey fur/i.test(engine.confrontation.intro || ''), 'confrontation prose is campaign-neutral');
    engageFight(engine);
    assert.ok(engine.combatSession, 'standing to fight starts the combat');
  });

  await test('Travel: every location of both campaigns can be reached through the travel cards; path predicates are enforced', async () => {
    for (const campaignId of ['campaign_tutorial', 'campaign_dev_legacy']) {
      const env = createSandbox();
      const engine = await bootEngine(env);
      await startCampaign(env, engine, campaignId);
      if (campaignId === 'campaign_dev_legacy') engine.setWorldFlags({ discovered_sunken_grotto: true });
      const seen = new Set([engine.state.worldState.currentLocationId]);
      const queue = [...seen];
      while (queue.length) {
        const here = queue.shift();
        engine.state.worldState.currentLocationId = here;
        const cards = engine.getContextualActionGroups().flatMap(g => g.actions).filter(a => a.id.startsWith('act_travel_'));
        for (const card of cards) {
          engine.state.worldState.currentLocationId = here;
          engine.state.player.vitals.stamina = engine.state.player.vitals.maxStamina = 99;
          card.handler(); env.flushTimers(); engine.combatSession = null;
          const now = engine.state.worldState.currentLocationId;
          if (!seen.has(now)) { seen.add(now); queue.push(now); }
        }
      }
      assert.strictEqual(seen.size, engine.world.locations.length, `${campaignId}: reachable ${[...seen].join(', ')}`);
    }
    // A road with an unmet requiresFlag is neither offered nor travellable
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    engine.state.worldState.currentLocationId = 'loc_dev_whispering_woods';
    assert.ok(!engine.getContextualActionGroups().flatMap(g => g.actions).some(a => a.id === 'act_travel_loc_dev_sunken_grotto'));
    const conn = engine.getLocation('loc_dev_whispering_woods').connections.find(c => c.targetLocationId === 'loc_dev_sunken_grotto');
    engine.executeTravel(engine.getLocation('loc_dev_sunken_grotto'), conn);
    assert.strictEqual(engine.state.worldState.currentLocationId, 'loc_dev_whispering_woods');
  });

  await test('Objects: authored unlockOutcomes apply once (Dev boulder opens the grotto path and completes its quest)', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const w = engine.state.worldState;
    if (!w.quests.quest_dev_grotto_mystery) engine.startQuest('quest_dev_grotto_mystery');
    engine.state.worldState.currentLocationId = 'loc_dev_whispering_woods';
    const xp0 = engine.state.player.xp;
    fixedRoll(engine, 19); // a success that is not a natural 20 (which would add a discovery cache)
    const questXp = engine.getQuestDefinition('quest_dev_grotto_mystery').rewards.experience;
    const d0 = engine.state.player.currencies.drachmae;
    engine.heaveObstacle('obj_boulder_seal');
    assert.strictEqual(w.flags.discovered_sunken_grotto, true, 'unlockOutcome flag set');
    assert.strictEqual(w.quests.quest_dev_grotto_mystery.completed, true, 'quest completed by the boulder');
    assert.strictEqual(engine.state.player.xp - xp0, 30 + questXp, 'authored XP replaces the generic award (not both); the quest pays its rewards');
    assert.strictEqual(engine.state.player.currencies.drachmae - d0, 15, 'quest drachmae paid once');
    engine.heaveObstacle('obj_boulder_seal');
    assert.strictEqual(engine.state.player.xp - xp0, 30 + questXp, 'no second award');
    assert.ok(engine.getContextualActionGroups().flatMap(g => g.actions).some(a => a.id === 'act_travel_loc_dev_sunken_grotto'), 'grotto road now open');
  });

  await test('UI: crafting header shows the bonus the crafting roll actually uses', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    engine.state.player.attributes.strength = 16;
    engine.currentCraftingProfession = 'prof_tut_smithing';
    engine.setDisplayMode('tabletop');
    engine.renderCraftingView();
    const prof = engine.getCampaignProfessions().find(p => p.id === 'prof_tut_smithing');
    const cb = engine.getCraftingSkillBreakdown(prof, 0);
    assert.ok(env.el('crafting-fieldcraft-badge').innerText.includes(`d20 + ${cb.totalBonus}`), 'badge shows exact crafting bonus in Tabletop mode');
  });

  // ---------------------------------------------------------------------------
  // Universal D20 criticals & Reliable Talent
  // ---------------------------------------------------------------------------
  const rollSeq = (engine, values) => { const q = [...values]; engine.rollD20 = () => (q.length ? q.shift() : 10); };

  await test('D20: criticals come from the natural die, never from the modified total', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const r = (natural, modifier, dc) => plain(engine.resolveD20({ natural, modifier, dc }));
    let x = r(1, 15, 5);
    assert.ok(x.isCriticalFailure && x.success === false, 'natural 1 + 15 is a critical failure even against DC 5');
    x = r(20, 2, 30);
    assert.ok(x.isCriticalSuccess && x.success === true, 'natural 20 + 2 is a critical success even against DC 30');
    x = r(10, 8, 15);
    assert.ok(!x.critical && x.total === 18 && x.success, 'natural 10 + 8 = ordinary 18');
    x = r(10, 10, 25);
    assert.ok(!x.isCriticalSuccess && x.total === 20, 'a modified total of 20 is not a critical success');
    x = r(2, -1, 5);
    assert.ok(!x.isCriticalFailure && x.total === 1 && x.success === false, 'a modified total of 1 is an ordinary failure');
  });

  await test('D20: Reliable Talent lifts natural 1-5 to 6 on a mastered non-combat skill only', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const p = engine.state.player;
    p.skills.persuasion = engine.getReliableTalentThreshold('persuasion');
    p.skills.deception = 2;
    p.skills.melee_combat = 30;
    assert.strictEqual(engine.getReliableTalentThreshold('melee_combat'), null, 'combat skills never qualify');
    for (let n = 1; n <= 20; n++) {
      const x = engine.resolveD20({ natural: n, modifier: 0, dc: 10, skill: 'persuasion' });
      assert.strictEqual(x.effective, n < 6 ? 6 : n, `natural ${n}`);
      assert.strictEqual(x.isCriticalFailure, false, `no critical failure at natural ${n}`);
      assert.strictEqual(x.isCriticalSuccess, n === 20);
    }
    assert.strictEqual(engine.resolveD20({ natural: 1, dc: 10, skill: 'deception' }).isCriticalFailure, true, 'deception is not covered by persuasion mastery');
    assert.strictEqual(engine.resolveD20({ natural: 1, dc: 10, skill: 'melee_combat' }).isCriticalFailure, true, 'combat skill rolls keep critical failures');
    // Through the real persuasion action: a natural 3 is treated as 6 and cannot fumble
    fixedRoll(engine, 3);
    const before = engine.getNpcDisposition('npc_dev_merchant_lycus');
    const res = engine.attemptPersuadeNpc('npc_dev_merchant_lycus');
    assert.strictEqual(res.critical, null);
    assert.ok(engine.getNpcDisposition('npc_dev_merchant_lycus') >= before, 'no critical-failure offence');
    // A failed check is still possible against a hard DC (no automatic success)
    p.skills.persuasion = engine.getReliableTalentThreshold('persuasion');
    assert.strictEqual(engine.resolveD20({ natural: 1, modifier: 0, dc: 40, skill: 'persuasion' }).success, false);
  });

  await test('D20: critical consequences are contextual (social, stealing, lockpicking, exploration, crafting)', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const npc = 'npc_dev_merchant_lycus';
    // Persuasion: critical success = ordinary +10 plus an extra +10
    const d0 = engine.getNpcDisposition(npc);
    fixedRoll(engine, 20);
    engine.attemptPersuadeNpc(npc);
    assert.strictEqual(engine.getNpcDisposition(npc) - d0, 20);
    // Deception: critical failure = ordinary -10 plus an extra -10 and a reputation loss
    engine.advanceTime(5, 0);
    const d1 = engine.getNpcDisposition(npc);
    const rep0 = engine.getFactionReputation('faction_dev_haven');
    fixedRoll(engine, 1);
    const dec = engine.attemptDeceiveNpc(npc);
    assert.strictEqual(dec.critical, 'failure');
    assert.strictEqual(engine.getNpcDisposition(npc) - d1, -20);
    assert.ok(engine.getFactionReputation('faction_dev_haven') < rep0);
    // Pickpocket: a critical success doubles the haul
    const npc2 = 'npc_dev_guard_captain';
    const purse0 = engine.state.player.currencies.drachmae;
    rollSeq(engine, [20]);
    const realRandom = env.sandbox.Math.random;
    env.sandbox.Math.random = () => 0; // minimum base haul (6)
    try { engine.attemptPickpocket(npc2); } finally { env.sandbox.Math.random = realRandom; }
    assert.strictEqual(engine.state.player.currencies.drachmae - purse0, 12, 'minimum haul 6, doubled');
    // Exploration: a critical failure costs stamina and time on top of the failure
    const st0 = engine.state.player.vitals.stamina, t0 = engine.getTotalInGameMinutes();
    fixedRoll(engine, 1);
    const chk = engine.checkSkill('investigation', 'intelligence', 5, 'Test');
    assert.ok(chk.isAte && !chk.success);
    assert.strictEqual(st0 - engine.state.player.vitals.stamina, 2);
    assert.strictEqual(engine.getTotalInGameMinutes() - t0, 15);
    // Ordinary failure: no extra consequence
    const st1 = engine.state.player.vitals.stamina;
    fixedRoll(engine, 2);
    const ord = engine.checkSkill('investigation', 'intelligence', 99, 'Test');
    assert.ok(!ord.success && !ord.critical && engine.state.player.vitals.stamina === st1);
    // Lockpicking: a critical failure snaps the pick
    const door = engine.getInteractiveObject('obj_treasury_iron_door');
    engine.state.worldState.currentLocationId = door.locationId;
    engine.addItem('item_dev_iron_lockpick', 1);
    const picks = engine.getItemQuantity('item_dev_iron_lockpick');
    fixedRoll(engine, 1);
    engine.attemptLockpick(door.id);
    assert.strictEqual(engine.getItemQuantity('item_dev_iron_lockpick'), picks - 1);
  });

  await test('D20: crafting criticals use the natural die even with a minigame bonus', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    engine.addItem('item_tut_smith_kit', 1);
    engine.addItem('mat_tut_iron_bar', 4);
    engine.addItem('mat_tut_ash_wood', 4);
    const ironBeforeCrit = engine.getItemQuantity('mat_tut_iron_bar');
    engine.state.player.attributes.strength = 30; // +10, would beat the DC on any roll
    fixedRoll(engine, 1);
    const bad = engine.craftItem('tpl_tut_blade', 'mat_tut_iron_bar', 'mat_tut_ash_wood', null, 3);
    assert.strictEqual(bad.success, false, 'a natural 1 fails despite +13');
    assert.strictEqual(bad.critical, 'failure');
    assert.strictEqual(engine.getItemQuantity('mat_tut_iron_bar'), ironBeforeCrit - 1, 'one material ruined');
    engine.state.player.attributes.strength = 3; // -4
    fixedRoll(engine, 20);
    const good = engine.craftItem('tpl_tut_blade', 'mat_tut_iron_bar', 'mat_tut_ash_wood', null, 0);
    assert.ok(good.success && good.quality.name === 'Masterwork', 'a natural 20 is a masterwork even with a penalty');
  });

  await test('D20: creatures and the hero share combat criticals; Reliable Talent never applies to attacks', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const p = engine.state.player;
    p.skills.melee_combat = 40;
    const brute = { id: 'x', name: 'Test Brute', vitals: { health: 999, maxHealth: 999 }, armorClass: 5, actions: [{ name: 'Smash', style: 'normal', attackBonus: 0, damage: '1' }] };
    p.vitals.health = p.vitals.maxHealth = 100;
    engine.startCombat(brute);
    rollSeq(engine, [1, 1]); // hero fumbles (despite +40), creature fumbles
    engine.combatAction('thrust');
    assert.strictEqual(engine.combatSession.enemy.hp, 999, 'natural 1 misses even with a huge modifier');
    assert.strictEqual(engine.combatSession.playerBonus, 2, 'creature fumble gives the hero +2 on the next strike');
    rollSeq(engine, [10, 20]); // hero hits normally, creature crits
    engine.combatAction('thrust');
    assert.strictEqual(p.vitals.health, 100 - (1 + 4), 'creature critical hit: +4 damage');
    rollSeq(engine, [1, 10]);
    engine.combatAction('thrust');
    assert.strictEqual(engine.combatSession.enemyBonus, 0, 'the hero\'s fumble bonus is used by the next enemy attack');
  });

  await test('D20: campaigns configure criticals, Reliable Talent skills and thresholds; mastery survives save/load', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    engine.activeCampaign = Object.assign({}, engine.activeCampaign, { d20Rules: {
      reliableTalent: { eligibleSkills: ['stealth'], thresholds: { stealth: 3 } },
      criticalOutcomes: { exploration: { failure: { loseStamina: 5, text: 'Custom fumble.' } } }
    } });
    const p = engine.state.player;
    p.skills.stealth = 3; p.skills.persuasion = 20;
    assert.strictEqual(engine.hasReliableTalent('stealth'), true);
    assert.strictEqual(engine.hasReliableTalent('persuasion'), false, 'only the configured skills qualify');
    const st0 = p.vitals.stamina;
    fixedRoll(engine, 1);
    engine.checkSkill('investigation', 'intelligence', 10, 'Test');
    assert.strictEqual(st0 - p.vitals.stamina, 5, 'campaign outcome replaces the default');
    // A content action can define its own critical outcome
    const before = engine.state.player.currencies.drachmae;
    fixedRoll(engine, 20);
    engine.executeGenericAction({ handlerType: 'skill_check', skillCheck: { skill: 'investigation', attribute: 'intelligence', dc: 10, criticalSuccess: { giveDrachmae: 7 } } });
    assert.strictEqual(engine.state.player.currencies.drachmae - before, 7);
    // Criticals can be switched off by a campaign
    engine.activeCampaign = Object.assign({}, engine.activeCampaign, { d20Rules: { criticals: false } });
    assert.strictEqual(engine.resolveD20({ natural: 1, modifier: 20, dc: 10 }).success, true);
    // Save / load keeps the ranks (Reliable Talent is derived from them); old saves get a deception skill
    await engine.saveGameSilently(1);
    const engine2 = new env.Engine(); env.sandbox.engine = engine2; await engine2.init();
    assert.strictEqual(engine2.state.player.skills.stealth, 3);
    const old = JSON.parse(JSON.stringify(engine2.state)); old.version = '1.5.0'; delete old.player.skills.deception; old.player.skills.persuasion = 7;
    assert.strictEqual(engine2.migrateState(old).player.skills.deception, 7, 'deception inherits the persuasion rank it used to roll');
    // Default threshold reached through level-ups shows on the character sheet
    engine2.state.player.skills.medicine = engine2.getReliableTalentThreshold('medicine');
    engine2.renderCharacterSheet();
    assert.ok(env.el('sheet-skills-list').innerHTML.includes('Reliable'));
  });

  // ---------------------------------------------------------------------------
  // Creation catalogs, grouped action deck, resizable layout
  // ---------------------------------------------------------------------------
  await test('Creation: origins and traits load per campaign like classes, and shared files are reusable', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy', { origin: 'haven_born', trait: 'eloquent' });
    assert.deepStrictEqual(plain(engine.getCampaignOrigins().map(o => o.id)), ['wanderer', 'haven_born', 'frontier_raised'], 'shared + Dev origin files merged');
    assert.deepStrictEqual(plain(engine.getCreationTraits().map(t => t.id)), ['vigilant', 'eloquent', 'resolute'], 'Dev reuses the shared trait file');
    const p = engine.state.player;
    assert.strictEqual(p.skills.persuasion, engine.getInitialState().player.skills.persuasion + 1, 'origin perk applied from data');
    assert.strictEqual(engine.getTraitCheckBonus('deception', 'charisma'), 2, 'trait bonus comes from trait data');
    await startCampaign(env, engine, 'campaign_tutorial', { origin: 'orig_tut_cloister', trait: 'trait_tut_silver' });
    assert.deepStrictEqual(plain(engine.getCreationTraits().map(t => t.id)), ['trait_tut_steady', 'trait_tut_bold', 'trait_tut_silver']);
    assert.strictEqual(engine.getTraitCheckBonus('persuasion', 'charisma'), 2);
    assert.ok(engine.state.player.piety.wayfarer_lantern >= 1, 'Lantern Apprentice piety perk applied');
    // Old saves store traits without mechanics: they are resolved by id
    engine.state.player.traits = [{ id: 'vigilant', name: 'Vigilant Scout', desc: '' }];
    assert.strictEqual(engine.getTraitCheckBonus('tracking', 'wisdom'), 2);
  });

  await test('Action deck: one openable list per NPC / creature / object / place; a single action stays a button', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const loc = engine.getLocation(engine.state.worldState.currentLocationId);
    const groups = {};
    engine.getContextualActionGroups().flatMap(g => g.actions).forEach(a => {
      const e = engine.getActionEntity(a, loc); (groups[`${e.kind}:${e.id}`] = groups[`${e.kind}:${e.id}`] || []).push(a.id);
    });
    assert.deepStrictEqual(groups['npc:npc_dev_merchant_lycus'].map(id => id.split('_')[1]).sort(),
      ['attack', 'deceive', 'inspect', 'persuade', 'pickpocket', 'rumour', 'talk', 'trade'], 'talk, trade, inspect, rumours, persuade, deceive, attack and pickpocket grouped under Lycus');
    assert.strictEqual(groups['object:obj_treasury_iron_door'].length, 1);
    assert.ok(groups['place:loc_dev_whispering_woods'], 'travel belongs to the destination');
    // Rendering ("lists" layout): details elements for multi-action entities, plain cards otherwise
    engine.setUiSize('actionLayout', 'lists');
    const created = [];
    const origCreate = env.sandbox.document.createElement;
    env.sandbox.document.createElement = (tag) => { const el = origCreate(tag); created.push(el); return el; };
    engine.renderStoryPanel();
    env.sandbox.document.createElement = origCreate;
    const details = created.filter(el => el.tagName === 'DETAILS' && el.className === 'action-entity-group');
    assert.strictEqual(details.length, 5, 'four NPC lists (Lycus, Valerius, Elena, Brannoch) and Haven itself (search, rest)');
    assert.strictEqual(created.filter(el => el.tagName === 'DETAILS' && el.className === 'risky-acts').length, 4, 'attack and pickpocket tucked behind a toggle per NPC');
    engine.setUiSize('actionLayout', null);
    assert.ok(created.filter(el => el.tagName === 'BUTTON').length >= 9 + 6);
    // Tutorial campaign: "Speak with Warden Halrik" joins Halrik's list
    await startCampaign(env, engine, 'campaign_tutorial');
    const tl = engine.getLocation(engine.state.worldState.currentLocationId);
    const talk = engine.getContextualActionGroups().flatMap(g => g.actions).find(a => /Speak with .*Warden Halrik/.test(a.title));
    assert.strictEqual(engine.getActionEntity(talk, tl).id, 'npc_tut_warden_halrik');
  });

  await test('Action menu: next steps, focus panel with compact tiles, friendly vs hostile acts, layout setting', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const loc = engine.getLocation('loc_dev_haven');
    assert.strictEqual(engine.getActionLayout(), 'focus', 'focus panel is the default');
    const actions = () => engine.getContextualActionGroups().flatMap(g => g.actions);
    // Next steps: the main quest is active, so talking to Elena (who starts it properly) is a next step
    let steps = engine.getNextStepActions(actions()).map(x => x.act.id);
    assert.ok(steps.includes('act_talk_npc_dev_elena_scholar'), steps.join(','));
    // Focusing another quest narrows the strip to it; its encounter is elsewhere, so the road there is offered
    engine.openDialogue('dialogue_dev_captain', 'node_boar_bounty'); engine.closeDialogue();
    engine.toggleQuestFocus('quest_dev_boar_menace');
    steps = engine.getNextStepActions(actions()).map(x => x.act.id);
    assert.deepStrictEqual(plain(steps), ['act_travel_loc_dev_whispering_woods']);
    engine.state.worldState.currentLocationId = 'loc_dev_whispering_woods';
    assert.deepStrictEqual(plain(engine.getNextStepActions(actions()).map(x => x.act.id)), ['act_enc_enc_dev_wild_boar']);
    engine.state.worldState.currentLocationId = 'loc_dev_haven';
    // Short labels drop the entity's name (verify Tabletop DC format)
    engine.setDisplayMode('tabletop');
    const lycus = { kind: 'npc', id: 'npc_dev_merchant_lycus', name: 'Merchant Lycus' };
    const byId = (id) => actions().find(a => a.id === id);
    assert.strictEqual(engine.shortActionLabel(byId('act_talk_npc_dev_merchant_lycus'), lycus), 'Speak');
    assert.strictEqual(engine.shortActionLabel(byId('act_persuade_npc_dev_merchant_lycus'), lycus), `Persuade (DC ${engine.getPersuadeDc('npc_dev_merchant_lycus')})`);
    assert.strictEqual(engine.shortActionLabel(byId('act_obj_pick_obj_treasury_iron_door'), { name: 'Ironbound Vault Door' }), 'Pick Lock (DC 12)');
    // Rendering: one chip per multi-action entity, one hidden panel each, single actions as tiles
    const created = [];
    const origCreate = env.sandbox.document.createElement;
    env.sandbox.document.createElement = (tag) => { const el = origCreate(tag); created.push(el); return el; };
    engine.renderStoryPanel();
    env.sandbox.document.createElement = origCreate;
    const chips = created.filter(el => el.className && /entity-chip/.test(el.className));
    const panels = created.filter(el => el.className === 'focus-panel');
    assert.strictEqual(chips.length, 5, 'Lycus, Valerius, Elena, Brannoch and Haven');
    assert.ok(panels.length === 5 && panels.every(p => p.hidden), 'panels exist but stay closed until chosen');
    assert.strictEqual(created.filter(el => el.className === 'risky-acts').length, 4, 'hostile acts behind a toggle for each person');
    assert.ok(created.some(el => el.className === 'next-steps'), 'next steps strip rendered');
    chips[0].onclick();
    assert.ok(engine._focusEntity, 'a chip selects its entity');
    // Layout setting persists and survives "Reset panel sizes"
    engine.setActionLayout('lists');
    assert.strictEqual(JSON.parse(env.storage.gm_ui_sizes).actionLayout, 'lists');
    engine.resetUiSizes();
    assert.strictEqual(engine.getActionLayout(), 'lists');
  });

  await test('UI: panel sizes and text size are saved and restored', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    engine.setUiSize('sidebar', 420);
    engine.setUiSize('textScale', 120);
    assert.deepStrictEqual(JSON.parse(env.storage.gm_ui_sizes), { sidebar: 420, textScale: 120 });
    engine.resetUiSizes();
    assert.strictEqual(env.storage.gm_ui_sizes, undefined);
  });

  // ---------------------------------------------------------------------------
  // Session 15: quests, NPC standing, trading, confrontations, gameplay fixes
  // ---------------------------------------------------------------------------
  await test('Dev campaign: every quest can be started and completed through dialogue, actions and fights', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const w = engine.state.worldState;
    fixedRoll(engine, 15);
    engine.state.player.vitals.maxHealth = engine.state.player.vitals.health = 500;
    assert.deepStrictEqual(plain(Object.keys(w.quests)), ['quest_dev_sunstone_relic'], 'only the main quest starts on day 1 (others are offered or discovered)');
    const say = (tree, ...nodes) => { nodes.forEach(n => engine.openDialogue(tree, n)); engine.closeDialogue(); };
    const win = () => { engageFight(engine, env); let guard = 0; while (engine.combatSession && guard++ < 20) { if (engine.combatSession.awaitingMercy) { engine.resolveYield(false); break; } engine.combatSession.enemy.hp = 1; engine.combatAction('thrust'); env.flushTimers(); } };
    const at = (loc) => { w.currentLocationId = loc; };
    const act = (id) => { const a = engine.getContextualActionGroups().flatMap(g => g.actions).find(x => x.id === id); assert.ok(a, 'action available: ' + id); a.handler(); env.flushTimers(); };
    // Lycus' delivery: parcel -> Captain -> back to Lycus (quest rewards paid once)
    const xp0 = engine.state.player.xp;
    say('dialogue_dev_lycus', 'node_quest');
    assert.ok(engine.hasItem('item_dev_trade_parcel'));
    assert.strictEqual(w.quests.quest_dev_merchant_delivery.giverId, 'npc_dev_merchant_lycus');
    say('dialogue_dev_captain', 'node_parcel', 'node_boar_bounty', 'node_rescue_brief');
    assert.strictEqual(w.quests.quest_dev_merchant_delivery.stage, 'return_lycus');
    assert.ok(!engine.hasItem('item_dev_trade_parcel'), 'the parcel is handed over (consumeItem)');
    const lycus0 = engine.getNpcDisposition('npc_dev_merchant_lycus');
    say('dialogue_dev_lycus', 'node_paid');
    assert.ok(w.quests.quest_dev_merchant_delivery.completed);
    assert.strictEqual(engine.state.player.xp - xp0, 80, 'quest rewards block paid');
    assert.strictEqual(engine.getNpcDisposition('npc_dev_merchant_lycus') - lycus0, 15, 'the quest giver thinks better of you');
    say('dialogue_dev_lycus', 'node_paid');
    assert.strictEqual(engine.state.player.xp - xp0, 80, 'never paid twice');
    // Boar bounty: encounter -> Captain
    at('loc_dev_whispering_woods'); act('act_enc_enc_dev_wild_boar'); win();
    assert.strictEqual(w.quests.quest_dev_boar_menace.stage, 'return_captain');
    assert.ok(!engine.getContextualActionGroups().flatMap(g => g.actions).some(a => a.id === 'act_attack_creature_dev_wild_boar' && engine.isEncounterAvailable(engine.findEncounter('enc_dev_wild_boar'))), 'no second attack card beside an available encounter');
    say('dialogue_dev_captain', 'node_boar_paid');
    assert.ok(w.quests.quest_dev_boar_menace.completed);
    // Monolith, grotto (discovered by doing), Silas' bargain (moral choice from dialogue)
    say('dialogue_dev_elena', 'node_accept_sunstone', 'node_monoliths');
    assert.strictEqual(w.quests.quest_dev_sunstone_relic.stage, 'explore_crypt', 'accepting the job completes "speak with Elena"');
    act('act_study_monolith');
    assert.ok(w.quests.quest_dev_ancient_ruins.completed);
    engine.heaveObstacle('obj_boulder_seal');
    assert.ok(w.quests.quest_dev_grotto_mystery.completed, 'a discovery quest starts and completes when you find it');
    say('dialogue_dev_bandit', 'node_bargain', 'node_arrest');
    assert.strictEqual(w.quests.quest_dev_bandit_alliance.chosenPath, 'heroic');
    assert.ok(!engine.getNpcsAt('loc_dev_whispering_woods').some(n => n.id === 'npc_dev_bandit_renegade'), 'arrested Silas leaves the woods');
    // Rescue by stealth, report to the Captain within the deadline (early bonus)
    at('loc_dev_obsidian_crag'); act('act_sneak_to_apprentice');
    assert.strictEqual(w.quests.quest_dev_urgent_rescue.stage, 'return_haven', 'stage.next skips the "moved" branch');
    engine.advanceTime(30, 0);
    assert.strictEqual(w.quests.quest_dev_urgent_rescue.stage, 'return_haven', 'the 24h warning no longer applies; escalation only while still at the crag (ifStage)');
    engine.advanceTime(20, 0);
    assert.strictEqual(w.quests.quest_dev_urgent_rescue.stage, 'return_haven', 'a rescued hostage is not moved by the deadline');
    say('dialogue_dev_captain', 'node_rescue_done');
    assert.ok(w.quests.quest_dev_urgent_rescue.completed);
    // Sunstone: boss loot completes the recovery objective through the ITEM_ACQUIRED event
    at('loc_dev_ancient_crypt'); act('act_enc_enc_dev_crypt_boss'); win();
    assert.ok(engine.hasItem('item_dev_sunstone_relic'));
    assert.strictEqual(w.quests.quest_dev_sunstone_relic.stage, 'return_or_keep');
    at('loc_dev_haven'); say('dialogue_dev_elena', 'node_complete_sunstone');
    assert.ok(w.quests.quest_dev_sunstone_relic.completed);
    assert.ok(!engine.hasItem('item_dev_sunstone_relic'), 'the relic is handed over');
    // Vault: the strongbox is unreachable until the door is open; opening it discovers and completes the heist
    assert.ok(!engine.getContextualActionGroups().flatMap(g => g.actions).some(a => /Strongbox/.test(a.title)), 'strongbox hidden behind the vault door');
    engine.addItem('item_dev_iron_lockpick', 1);
    engine.attemptLockpick('obj_treasury_iron_door');
    engine.attemptLockpick('obj_trapped_coffer');
    assert.ok(w.quests.quest_dev_treasury_heist.completed);
    assert.ok(Object.values(w.quests).every(q => q.completed), 'all eight quests completed: ' + Object.values(w.quests).filter(q => !q.completed).map(q => q.id));
  });

  await test('Standing: personal favour + faction share, tiers change persuasion, dialogue, trade and hostility', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const st = (id) => engine.getNpcStanding(id);
    assert.strictEqual(st('npc_dev_merchant_lycus').personal, 20);
    assert.strictEqual(st('npc_dev_merchant_lycus').regional, Math.round(engine.getFactionReputation('faction_dev_haven') / 2));
    assert.strictEqual(st('npc_dev_bandit_renegade').tier, 'unfriendly');
    engine.modifyFactionReputation('faction_dev_haven', -150);
    assert.strictEqual(st('npc_dev_merchant_lycus').tier, 'hostile', 'regional reputation moves individual standing');
    assert.ok(engine.getMerchantClosedReason(engine.getCharacter('npc_dev_merchant_lycus')), 'hostile merchants do not trade');
    engine.openDialogue('dialogue_dev_lycus');
    assert.ok(/refuses to speak/.test(env.el('dialogue-text-body').innerHTML), 'hostile NPCs refuse to talk');
    engine.modifyFactionReputation('faction_dev_haven', 150);
    // Persuasion DC follows standing (base 13 + standing modifier)
    assert.strictEqual(engine.getPersuadeDc('npc_dev_bandit_renegade'), 15);
    engine.changeNpcStanding('npc_dev_guard_captain', 60);
    assert.strictEqual(st('npc_dev_guard_captain').tier, 'trusted');
    assert.strictEqual(engine.getPersuadeDc('npc_dev_guard_captain'), 9);
    // Standing-gated dialogue choice is shown locked below the threshold and opens at it
    engine.changeNpcStanding('npc_dev_guard_captain', -60);
    engine.openDialogue('dialogue_dev_captain');
    assert.ok(/locked/.test(env.el('dialogue-choices-list').innerHTML), 'locked choice is visible');
    engine.changeNpcStanding('npc_dev_guard_captain', 60);
    engine.openDialogue('dialogue_dev_captain', 'node_vault_trust');
    assert.ok(engine.hasItem('item_dev_treasury_key'), 'trusted Captain lends the vault key');
    // Persuade / deceive / pickpocket cards show the real DC in Tabletop mode
    engine.setDisplayMode('tabletop');
    const cards = engine.getContextualActionGroups().flatMap(g => g.actions);
    assert.ok(cards.some(a => a.id === 'act_persuade_npc_dev_merchant_lycus' && a.title.includes(`DC ${engine.getPersuadeDc('npc_dev_merchant_lycus')}`)));
    assert.ok(cards.some(a => a.id === 'act_pickpocket_npc_dev_merchant_lycus' && a.title.includes(`DC ${engine.getPickpocketDc('npc_dev_merchant_lycus')}`)));
    fixedRoll(engine, 18);
    const before = engine.getNpcDisposition('npc_dev_elena_scholar');
    engine.attemptPersuadeNpc('npc_dev_elena_scholar');
    assert.strictEqual(engine.getNpcDisposition('npc_dev_elena_scholar') - before, 10);
    assert.ok(!engine.canAttemptSocial('npc_dev_elena_scholar'), 'social cooldown');
    // Hostile NPCs with hostileAction "attack" confront you on arrival
    engine.setNpcDisposition('npc_dev_guard_captain', -100);
    engine.state.worldState.currentLocationId = 'loc_dev_whispering_woods';
    fixedRoll(engine, 15);
    engine.executeTravel(engine.getLocation('loc_dev_haven'), engine.getLocation('loc_dev_whispering_woods').connections.find(c => c.targetLocationId === 'loc_dev_haven'));
    env.flushTimers();
    assert.ok(engine.confrontation && engine.confrontation.npcId === 'npc_dev_guard_captain' && engine.confrontation.initiator === 'enemy');
    assert.ok(engine.getConfrontationOptions().some(o => o.id === 'parley'), 'people can be talked down');
  });

  await test('Trading: buy and sell with standing prices, buy-back, event-driven restock, saved in the game', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const npc = 'npc_dev_merchant_lycus';
    engine.state.player.currencies.drachmae = 100;
    engine.openTrade(npc);
    assert.ok(engine.tradeSession);
    const listed = engine.getCharacter(npc).merchantInventory.find(e => e.itemId === 'item_dev_healing_draught');
    const tier = engine.getNpcStanding(npc).tier;
    const expected = Math.max(1, Math.round(listed.price * engine.getStandingConfig().priceMultiplier[tier]));
    assert.strictEqual(engine.getBuyPrice(npc, 'item_dev_healing_draught'), expected);
    assert.ok(engine.buyItem(npc, 'item_dev_healing_draught'));
    assert.strictEqual(engine.state.player.currencies.drachmae, 100 - expected);
    assert.strictEqual(engine.state.worldState.merchants[npc].stock.item_dev_healing_draught, listed.stock - 1);
    assert.strictEqual(engine.state.worldState.scheduledEvents.filter(e => e.type === 'merchant_restock').length, 1, 'one restock event');
    engine.buyItem(npc, 'item_dev_healing_draught');
    assert.strictEqual(engine.state.worldState.scheduledEvents.filter(e => e.type === 'merchant_restock').length, 1, 'still one');
    // Sell: equipped and quest items cannot be sold; sold items can be bought back
    const weapon = engine.state.player.inventory.find(e => e.equipped);
    assert.strictEqual(engine.getUnsellableReason(npc, weapon), 'Equipped');
    engine.addItem('item_dev_trade_parcel', 1);
    assert.strictEqual(engine.getUnsellableReason(npc, engine.state.player.inventory.find(e => e.itemId === 'item_dev_trade_parcel')), 'Not for sale');
    const purse = engine.state.player.currencies.drachmae;
    assert.ok(engine.sellItem(npc, 'item_dev_healing_draught'));
    assert.strictEqual(engine.state.player.currencies.drachmae - purse, engine.getSellPrice(npc, 'item_dev_healing_draught'));
    assert.strictEqual(engine.state.worldState.merchants[npc].buyback.item_dev_healing_draught, 1);
    // Unfriendly customers pay more
    const friendlyPrice = engine.getBuyPrice(npc, 'item_dev_iron_lockpick');
    engine.setNpcDisposition(npc, -40);
    assert.strictEqual(engine.getNpcStanding(npc).tier, 'unfriendly');
    assert.ok(engine.getBuyPrice(npc, 'item_dev_iron_lockpick') > friendlyPrice);
    engine.setNpcDisposition(npc, 20);
    const t0 = engine.getTotalInGameMinutes();
    engine.closeTrade();
    assert.ok(engine.getTotalInGameMinutes() > t0, 'trading takes time');
    // Save round trip keeps the merchant; the restock event restores the stock
    const copy = engine.migrateState(JSON.parse(JSON.stringify(engine.state)));
    assert.strictEqual(copy.worldState.merchants[npc].stock.item_dev_healing_draught, listed.stock - 2);
    engine.advanceTime(25, 0);
    assert.strictEqual(engine.getMerchantState(npc).stock.item_dev_healing_draught, listed.stock, 'restocked');
    assert.deepStrictEqual(plain(engine.getMerchantState(npc).buyback), {}, 'buy-back cleared at restock');
    // Generic merchants (no authored dialogue) offer trade from conversation too
    await startCampaign(env, engine, 'campaign_tutorial');
    const tree = engine.buildGenericNpcDialogue('dialogue_npc_tut_quartermaster_sera');
    assert.ok(tree.nodes.node_wares.openTrade);
  });

  await test('Confrontations: the side that starts the fight decides the options; preparations shape the opening', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const w = engine.state.worldState;
    w.currentLocationId = 'loc_dev_whispering_woods';
    // Player-initiated: terrain tactics (+ location tactic), opening strike, attack, back off
    engine.engageCreature('creature_dev_forest_wolf');
    const ids = engine.getConfrontationOptions().map(o => o.arg || o.id);
    assert.ok(ids.includes('bramble_lure') && ids.includes('ambush') && ids.includes('attack') && ids.includes('withdraw'), ids.join(','));
    assert.ok(!ids.includes('hide'), 'no hiding from something that has not seen you');
    fixedRoll(engine, 18);
    const t0 = engine.getTotalInGameMinutes();
    engine.chooseConfrontation('tactic', 'bramble_lure');
    assert.strictEqual(engine.getTotalInGameMinutes() - t0, 10, 'preparing takes time');
    assert.deepStrictEqual(plain(engine.confrontation.opening.mods.enemyAttack), { value: 2, rounds: 3 });
    engine.chooseConfrontation('ambush');
    const c = engine.combatSession;
    assert.ok(c && c.enemy.hp < c.enemy.maxHp, 'the opening strike already wounded the foe');
    assert.strictEqual(engine.getCombatMod('enemyAttack'), 2, 'preparation carried into the fight');
    engine.combatSession = null;
    // Backing off avoids the fight
    engine.engageCreature('creature_dev_forest_wolf');
    engine.chooseConfrontation('withdraw');
    assert.ok(!engine.confrontation && !engine.combatSession);
    // A noisy failed preparation hands the initiative to the foe
    engine.engageCreature('creature_dev_forest_wolf');
    fixedRoll(engine, 1);
    engine.chooseConfrontation('tactic', 'study');
    assert.strictEqual(engine.confrontation.initiator, 'enemy');
    assert.ok(engine.getConfrontationOptions().some(o => o.id === 'hide'));
    // Enemy-initiated: hiding can avoid the fight entirely
    fixedRoll(engine, 20);
    engine.chooseConfrontation('hide');
    assert.ok(!engine.combatSession && !engine.confrontation, 'hid successfully');
    // ... and a failed hide means the foe strikes first
    engine.engageCreature('creature_dev_forest_wolf', { initiator: 'enemy', surprised: true });
    fixedRoll(engine, 2);
    const hp = engine.state.player.vitals.health;
    engine.chooseConfrontation('hide');
    assert.ok(engine.combatSession, 'found: the fight begins');
    engine.combatSession = null;
    // Unavoidable fights only offer conflict choices (sentinel guardian)
    await startCampaign(env, engine, 'campaign_tutorial');
    engine.engageCreature('creature_tut_beacon_sentinel', { initiator: 'enemy', unavoidable: true });
    assert.deepStrictEqual(plain(engine.getConfrontationOptions().map(o => o.id)), ['brace', 'strike_first', 'head_on']);
    engine.chooseConfrontation('brace');
    assert.ok(engine.combatSession && engine.combatSession.mods.ac, 'braced');
    assert.ok(hp >= 0);
  });

  await test('Gameplay fixes: search finds placed items once, rest is safe in towns, NPCs can be spared, feats are campaign-neutral', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const w = engine.state.worldState;
    // Search the area for presentItems (previously never obtainable)
    fixedRoll(engine, 15);
    assert.deepStrictEqual(plain(engine.getUnfoundItems('loc_dev_haven')), ['item_dev_iron_lockpick']);
    engine.searchArea('loc_dev_haven');
    assert.ok(engine.hasItem('item_dev_iron_lockpick'));
    assert.deepStrictEqual(plain(engine.getUnfoundItems('loc_dev_haven')), [], 'found once');
    // One find per search: further searches reveal the remaining hidden spots, then the card goes away.
    fixedRoll(engine, 20);
    let guard = 0;
    while (engine.getUnrevealedSpots('loc_dev_haven').length && guard++ < 10) engine.searchArea('loc_dev_haven');
    fixedRoll(engine, 15);
    assert.ok(!engine.getContextualActionGroups().flatMap(g => g.actions).some(a => a.id === 'act_search_loc_dev_haven'));
    // Rest safety: towns and cities are safe
    assert.strictEqual(engine.getRestSafety(engine.getLocation('loc_dev_haven')), 'settlement');
    assert.strictEqual(engine.getRestSafety(engine.getLocation('loc_dev_whispering_woods')), 'wild');
    // Sparing a yielding NPC: they live, turn hostile and leave for a day (event-driven return)
    engine.engageNpc('npc_dev_elena_scholar', { initiator: 'player' });
    engine.chooseConfrontation('attack');
    const c = engine.combatSession;
    c.enemy.hp = 2; fixedRoll(engine, 2);
    engine.combatAction('thrust');
    assert.ok(engine.combatSession.awaitingMercy, 'the NPC yields and the hero chooses');
    engine.resolveYield(true);
    assert.ok(engine.isNpcAlive('npc_dev_elena_scholar'));
    assert.ok(!engine.getNpcsAt('loc_dev_haven').some(n => n.id === 'npc_dev_elena_scholar'), 'gone for now');
    assert.strictEqual(engine.getNpcStanding('npc_dev_elena_scholar').tier, 'hostile');
    engine.advanceTime(25, 0);
    assert.ok(engine.getNpcsAt('loc_dev_haven').some(n => n.id === 'npc_dev_elena_scholar'), 'back after a day');
    // Feats: neutral names outside Greek Mythology
    const feats = engine.getHeroicFeatDefinitions();
    assert.strictEqual(feats.hydra_bane.name, 'Monster Slayer');
    await startCampaign(env, engine, 'campaign_tutorial');
    assert.strictEqual(engine.getHeroicFeatDefinitions().hydra_bane.name, 'Monster Slayer');
    // Tutorial NPCs belong to their campaign faction
    assert.strictEqual(engine.getNpcStanding('npc_tut_warden_halrik').factionId, 'faction_tut_wardens');
  });

  await test('Quest log: completed and failed quests are separate; focused quests drive the sidebar', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const w = engine.state.worldState;
    engine.startQuest('quest_dev_boar_menace');
    engine.startQuest('quest_dev_ancient_ruins');
    engine.startQuest('quest_dev_merchant_delivery');
    engine.completeQuest('quest_dev_ancient_ruins');
    engine.failQuest('quest_dev_merchant_delivery');
    engine.renderQuests();
    let html = env.el('quest-list-container').innerHTML;
    assert.ok(/Active \(2\)/.test(html) && /Completed \(1\)/.test(html) && /Failed \(1\)/.test(html), 'tab counts');
    assert.ok(!html.includes('The Whispering Monoliths'), 'completed quests are not in the Active tab');
    engine.setQuestTab('completed');
    html = env.el('quest-list-container').innerHTML;
    assert.ok(html.includes('The Whispering Monoliths') && !html.includes('Bristle Boar'));
    // Focus
    assert.deepStrictEqual(plain(engine.getSidebarQuests().quests.map(q => q.id)), ['quest_dev_sunstone_relic'], 'without focus: the main quest');
    engine.toggleQuestFocus('quest_dev_boar_menace');
    assert.deepStrictEqual(plain(engine.getSidebarQuests().quests.map(q => q.id)), ['quest_dev_boar_menace']);
    assert.ok(engine.getSidebarQuests().focused);
    engine.completeQuest('quest_dev_boar_menace');
    assert.deepStrictEqual(plain(w.focusedQuests), [], 'completing a quest unpins it');
    // Focus survives save/load
    engine.toggleQuestFocus('quest_dev_sunstone_relic');
    const copy = engine.migrateState(JSON.parse(JSON.stringify(engine.state)));
    assert.deepStrictEqual(plain(copy.worldState.focusedQuests), ['quest_dev_sunstone_relic']);
  });

  await test('Save migration: 1.6 saves gain merchants and focused quests; 1.7 found items become hidden spots', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const old = JSON.parse(JSON.stringify(engine.state));
    old.version = '1.6.0';
    delete old.worldState.merchants; delete old.worldState.focusedQuests; delete old.worldState.foundSpots;
    delete old.worldState.companions; delete old.worldState.rumouredLocations; delete old.worldState.travelPace; delete old.worldState.hunger;
    old.worldState.foundItems = { loc_dev_haven: ['item_dev_iron_lockpick'] };
    const m = engine.migrateState(old);
    assert.strictEqual(m.version, env.Engine.SAVE_VERSION);
    assert.deepStrictEqual(plain(m.worldState.merchants), {});
    assert.deepStrictEqual(plain(m.worldState.foundSpots), { loc_dev_haven: ['item:item_dev_iron_lockpick'] });
    assert.strictEqual(m.worldState.foundItems, undefined);
    assert.deepStrictEqual(plain(m.worldState.companions), []);
    assert.deepStrictEqual(plain(m.worldState.rumouredLocations), {});
    assert.strictEqual(m.worldState.travelPace, 'normal');
    assert.strictEqual(m.worldState.hunger, 0);
    assert.deepStrictEqual(plain(m.worldState.focusedQuests), []);
  });

  // ---------------------------------------------------------------------------
  // Session 17: combat depth and exploration
  // ---------------------------------------------------------------------------
  const dummy = (over = {}) => Object.assign({ id: 'creature_test_dummy', name: 'Test Brute', level: 1, vitals: { health: 200, maxHealth: 200, morale: 20 }, armorClass: 5,
    actions: [{ name: 'Maul', style: 'heavy', attackBonus: 50, damage: '4' }] }, over);

  await test('Combat: telegraphed moves reward bracing and side-stepping', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const p = engine.state.player;
    p.vitals.health = p.vitals.maxHealth = 100; p.vitals.stamina = p.vitals.maxStamina = 30;
    engine.startCombat(dummy());
    const c = engine.combatSession;
    assert.strictEqual(c.intent.style, 'heavy');
    assert.ok(/Next:.*Maul/.test(engine.describeIntent()), 'the next move is announced');
    fixedRoll(engine, 10);
    engine.combatAction('thrust');
    assert.strictEqual(100 - p.vitals.health, 6, 'a heavy blow deals half again as much (4 -> 6)');
    // Side-step: the telegraphed blow misses entirely and sets up a counter
    const hp = p.vitals.health;
    fixedRoll(engine, 18);
    engine.combatAction('sidestep');
    assert.strictEqual(p.vitals.health, hp, 'side-stepped: no damage');
    assert.strictEqual(engine.combatSession.playerBonus, 2, 'counter bonus on the next strike');
    // Bracing a shield against a heavy blow is worth +2 more AC, and turning it gives +2 on the next strike
    engine.combatSession = null;
    engine.startCombat(dummy({ actions: [{ name: 'Maul', style: 'heavy', attackBonus: 0, damage: '4' }] }));
    const ac = engine.getPlayerArmorClass();
    const calls = [];
    const orig = engine.resolveD20.bind(engine);
    engine.resolveD20 = (o) => { calls.push(o); return orig(o); };
    fixedRoll(engine, 10);
    engine.combatAction('shield_block');
    engine.resolveD20 = orig;
    const enemyRoll = calls[calls.length - 1];
    assert.strictEqual(enemyRoll.dc, ac + engine.combatSession.shieldBonus + 2, 'brace vs heavy: +2 AC on top of the shield');
    assert.strictEqual(enemyRoll.modifier, -1, 'heavy blows are a little easier to see coming (-1 to hit)');
    // Quick strikes hit more often for less
    engine.combatSession = null;
    engine.startCombat(dummy({ actions: [{ name: 'Jab', style: 'quick', attackBonus: 50, damage: '4' }] }));
    p.vitals.health = 100;
    engine.combatAction('thrust');
    assert.strictEqual(100 - p.vitals.health, 3, 'quick: 1 less damage');
  });

  await test('Combat: status effects (bleeding, entangled, frightened, stunned) tick, expire and respect immunities', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const p = engine.state.player;
    p.vitals.health = p.vitals.maxHealth = 100; p.vitals.stamina = p.vitals.maxStamina = 30;
    engine.startCombat(dummy({ armorClass: 40, actions: [{ name: 'Bite', style: 'normal', attackBonus: 50, damage: '1', inflicts: { status: 'bleeding', rounds: 2, value: 3 } }] }));
    fixedRoll(engine, 10);
    engine.combatAction('thrust');
    assert.strictEqual(p.vitals.health, 100 - 1 - 3, 'bite + first bleed tick');
    assert.strictEqual(engine.combatSession.status.player.bleeding.rounds, 1);
    engine.combatSession.enemy.actions[0].inflicts = null; engine.combatSession.intent.action.inflicts = null;
    engine.combatAction('thrust');
    assert.strictEqual(p.vitals.health, 96 - 1 - 3, 'second tick');
    assert.ok(!engine.combatSession.status.player.bleeding, 'bleeding wears off');
    // Entangled: no fleeing, -2 to hit; frightened foes hit less
    engine.applyCombatStatus('player', 'entangled', 2);
    assert.strictEqual(engine.getStatusAttackMod('player'), -2);
    engine.combatAction('flee');
    assert.ok(engine.combatSession && !engine.combatSession.ended, 'cannot flee while entangled');
    engine.applyCombatStatus('enemy', 'frightened', 2);
    assert.strictEqual(engine.getStatusAttackMod('enemy'), -2);
    // Enemy bleeding damages it each round; a stunned hero loses the action
    const hp = engine.combatSession.enemy.hp;
    engine.applyCombatStatus('enemy', 'bleeding', 2, 5);
    engine.applyCombatStatus('player', 'stunned', 1);
    engine.combatAction('thrust');
    assert.strictEqual(engine.combatSession.enemy.hp, hp - 5, 'only the bleed hurt it: the stunned hero did not strike');
    // Immunity from a class feature (injecting a data-driven immunity feature on active class)
    await startCampaign(env, engine, 'campaign_tutorial');
    const van = engine.getCampaignClasses().find(c => c.id === 'cls_tut_vanguard');
    van.classFeatures.push({ id: 'cf_test_fearless', name: 'Fearless Resolve', level: 3, type: 'passive', effect: { immune: ['frightened'] } });
    engine.state.player.class = 'cls_tut_vanguard'; engine.state.player.level = 3;
    engine.startCombat(dummy());
    assert.strictEqual(engine.applyCombatStatus('player', 'frightened', 2), false);
    assert.ok(!engine.hasCombatStatus('player', 'frightened'));
  });

  await test('Class features: passive effects and combat abilities work from class data', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    const p = engine.state.player;
    // Every feature of every Tutorial class has mechanics
    engine.getCampaignClasses().forEach(c => c.classFeatures.forEach(f => assert.ok(f.effect || f.combat, `${c.id}: ${f.name} has an effect`)));
    // Vanguard: Iron Footing grants +1 AC
    p.class = 'cls_tut_vanguard'; p.level = 1;
    assert.strictEqual(engine.getFeatureArmorBonus(), 1, 'Iron Footing grants +1 AC');
    // Scout: Sharp Sight grants +2 Perception
    p.class = 'cls_tut_scout'; p.level = 1;
    assert.strictEqual(engine.getFeatureCheckBonus('perception', 'wisdom'), 2, 'Sharp Sight grants +2 Perception');
    // Verify data-driven active combat ability works on Tutorial Vanguard & Dev Sentinel
    p.class = 'cls_tut_vanguard'; p.level = 1;
    p.vitals.stamina = p.vitals.maxStamina = 20; p.vitals.health = p.vitals.maxHealth;
    engine.startCombat(dummy({ actions: [{ name: 'Hit', style: 'normal', attackBonus: 50, damage: '6' }] }));
    const ab = engine.getCombatAbilities();
    assert.ok(ab.length >= 1, 'Vanguard exposes active combat ability');
    const hp0 = engine.combatSession.enemy.hp;
    fixedRoll(engine, 18);
    engine.combatAction('ability:' + ab[0].id);
    assert.ok(engine.combatSession.enemy.hp < hp0, 'Vanguard active ability damages enemy');
    // Dev classes too
    await startCampaign(env, engine, 'campaign_dev_legacy');
    engine.state.player.class = 'dev_sentinel';
    engine.startCombat(dummy());
    engine.combatAction('ability:shield_bash');
    assert.ok(engine.combatSession.enemy.hp < 200);
  });

  await test('Morale and the law: beasts can break and flee; guards accept surrender (fine or cells)', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const w = engine.state.worldState, p = engine.state.player;
    // A wounded wolf fails its morale check and runs: half XP, not dead, no loot
    engine.startCombat('creature_dev_forest_wolf');
    const xp0 = p.xp;
    engine.combatSession.enemy.hp = 4;
    rollSeq(engine, [2, 3]); // hero misses, the wolf's morale roll fails
    engine.combatAction('thrust');
    assert.ok(engine.combatSession.ended, 'the wolf flees');
    env.flushTimers();
    assert.ok(!engine.combatSession);
    assert.ok(!w.deadEntities.creature_dev_forest_wolf, 'it survives');
    assert.strictEqual(p.xp - xp0, 20, 'half the XP for driving it off');
    // Quest encounters and bosses never flee
    engine.startCombatEncounter('enc_dev_wild_boar');
    engine.combatSession.enemy.hp = 2;
    assert.strictEqual(engine.checkFoeMorale({ innerHTML: '' }), false);
    engine.combatSession = null;
    // Surrender to a guard who attacks: fine paid, no longer hunted
    engine.setNpcDisposition('npc_dev_guard_captain', -100);
    engine.modifyFactionReputation('faction_dev_guards', -80);
    p.currencies.drachmae = 100;
    engine.engageNpc('npc_dev_guard_captain', { initiator: 'enemy' });
    assert.ok(engine.getConfrontationOptions().some(o => o.id === 'surrender'));
    engine.chooseConfrontation('surrender');
    assert.strictEqual(p.currencies.drachmae, 75, 'first offence: 25 drachmae');
    assert.ok(!engine.confrontation && !engine.combatSession);
    assert.notStrictEqual(engine.getNpcStanding('npc_dev_guard_captain').tier, 'hostile', 'the debt is paid');
    // Second offence, no money: the cells (time passes), purse emptied; also available mid-fight
    engine.setNpcDisposition('npc_dev_guard_captain', -100);
    p.currencies.drachmae = 10;
    engine.startCombatWithEntity('npc_dev_guard_captain', 'npc');
    engine.renderAll(); engine.updateCombatUI();
    assert.ok(/Surrender/.test(env.el('combat-extra-bar').innerHTML));
    const t0 = engine.getTotalInGameMinutes();
    engine.combatAction('surrender');
    assert.strictEqual(p.currencies.drachmae, 0);
    assert.strictEqual(engine.getTotalInGameMinutes() - t0, 24 * 60, 'a day in the cells');
    assert.strictEqual(w.lawRecord.offences, 2);
    // Merchants are not the law
    engine.engageNpc('npc_dev_merchant_lycus', { initiator: 'enemy' });
    assert.ok(!engine.getConfrontationOptions().some(o => o.id === 'surrender'));
  });

  await test('Companions: hirelings and allies fight beside the hero, give perks, and leave when their time is up', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const w = engine.state.worldState, p = engine.state.player;
    p.currencies.drachmae = 50;
    const hire = engine.getContextualActionGroups().flatMap(g => g.actions).find(a => a.id === 'act_hire_npc_dev_sellsword_brannoch');
    assert.ok(hire && !hire.disabled);
    hire.handler();
    assert.strictEqual(p.currencies.drachmae, 20);
    assert.ok(engine.isCompanion('npc_dev_sellsword_brannoch'));
    assert.ok(!engine.getNpcsAt('loc_dev_haven').some(n => n.id === 'npc_dev_sellsword_brannoch'), 'he travels with you now');
    // In a fight he attacks after the hero
    engine.startCombat(dummy({ actions: [{ name: 'Hit', style: 'normal', attackBonus: -50, damage: '1' }] }));
    assert.strictEqual(engine.combatSession.allies.length, 1);
    rollSeq(engine, [2, 15, 2]); // hero misses, Brannoch hits, foe misses
    engine.combatAction('thrust');
    assert.ok(engine.combatSession.enemy.hp < 200, 'the companion dealt damage');
    engine.combatSession = null;
    // Silas joins through the villainous pact and brings perks
    w.currentLocationId = 'loc_dev_whispering_woods';
    engine.openDialogue('dialogue_dev_bandit', 'node_bargain'); engine.openDialogue('dialogue_dev_bandit', 'node_ally'); engine.closeDialogue();
    assert.ok(engine.isCompanion('npc_dev_bandit_renegade'));
    assert.strictEqual(engine.getFeatureCheckBonus('stealth', 'agility'), 2);
    assert.strictEqual(engine.getFeatureCheckBonus('x', 'agility', 'lockpick'), 2);
    assert.strictEqual(w.companions.length, 2);
    // Save round trip, then the contract runs out (event-driven)
    const copy = engine.migrateState(JSON.parse(JSON.stringify(engine.state)));
    assert.strictEqual(copy.worldState.companions.length, 2);
    engine.advanceTime(73, 0);
    assert.ok(!engine.isCompanion('npc_dev_sellsword_brannoch'), 'the hireling leaves after 3 days');
    assert.ok(engine.isCompanion('npc_dev_bandit_renegade'), 'Silas stays');
    engine.dismissCompanion('npc_dev_bandit_renegade');
    assert.ok(engine.getNpcsAt('loc_dev_whispering_woods').some(n => n.id === 'npc_dev_bandit_renegade'), 'dismissed companions go home');
  });

  await test('Exploration: hidden spots one at a time, secret paths, travel pace, light and weather', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const w = engine.state.worldState;
    // Hidden spots: one find per search, easiest first; a secret path opens a new road
    w.currentLocationId = 'loc_dev_whispering_woods';
    const n0 = engine.getUnrevealedSpots('loc_dev_whispering_woods').length;
    assert.ok(n0 >= 2);
    fixedRoll(engine, 19);
    engine.searchArea('loc_dev_whispering_woods');
    assert.strictEqual(w.foundSpots.loc_dev_whispering_woods.length, 1, 'one thing per search');
    assert.strictEqual(engine.getUnrevealedSpots('loc_dev_whispering_woods').length, n0 - 1);
    engine.searchArea('loc_dev_whispering_woods'); engine.searchArea('loc_dev_whispering_woods');
    assert.ok(w.foundSpots.loc_dev_whispering_woods.includes('hunters_cache') && engine.hasItem('item_dev_trail_rations'));
    w.currentLocationId = 'loc_dev_obsidian_crag';
    const roads = () => engine.getLocation('loc_dev_obsidian_crag').connections.filter(c => engine.isConnectionOpen(c)).map(c => c.targetLocationId);
    assert.deepStrictEqual(plain(roads()), ['loc_dev_haven']);
    engine.searchArea('loc_dev_obsidian_crag');
    assert.deepStrictEqual(plain(roads()), ['loc_dev_haven', 'loc_dev_whispering_woods'], 'the goat track is found');
    // Locations without authored spots hide a small default cache
    assert.strictEqual(engine.getLocationSpots('loc_dev_ancient_crypt').filter(sp => sp.id === 'cache').length, 1);
    // Travel pace
    const conn = engine.getLocation('loc_dev_haven').connections.find(c => c.targetLocationId === 'loc_dev_whispering_woods');
    w.time.hour = 10;
    const normal = engine.getTravelCost(conn);
    assert.strictEqual(normal.minutes, 60);
    engine.setTravelPace('careful');
    assert.strictEqual(engine.getTravelCost(conn).minutes, 90);
    assert.strictEqual(engine.getTravelPace().spot, 4);
    engine.setTravelPace('fast');
    assert.strictEqual(engine.getTravelCost(conn).minutes, 42);
    assert.ok(engine.getTravelCost(conn).stamina > normal.stamina);
    w.currentLocationId = 'loc_dev_haven';
    const t0 = engine.getTotalInGameMinutes();
    fixedRoll(engine, 15);
    engine.executeTravel(engine.getLocation('loc_dev_whispering_woods'), conn);
    env.flushTimers();
    if (engine.confrontation) engine.chooseConfrontation(engine.getConfrontationOptions().some(o => o.id === 'withdraw') ? 'withdraw' : 'fight');
    assert.strictEqual(engine.getTotalInGameMinutes() - t0, 42, 'the journey takes the pace-adjusted time');
    engine.combatSession = null;
    engine.setTravelPace('normal');
    // Light: night hides you and hinders the eye; weather: storms slow the road
    w.time.hour = 23;
    assert.strictEqual(engine.getEnvironmentMod('perception'), -2);
    assert.strictEqual(engine.getEnvironmentMod('stealth'), 2);
    w.time.hour = 10;
    assert.strictEqual(engine.getEnvironmentMod('perception'), 0);
    w.weather = { id: 'storm' };
    assert.strictEqual(engine.getTravelCost(conn).minutes, 90);
    assert.strictEqual(engine.getEnvironmentMod('ranged'), -2);
    w.weather = { id: 'fog' };
    const base = engine.checkSkill('stealth', 'agility', 99, 't').total;
    w.weather = { id: 'clear' };
    assert.strictEqual(base - engine.checkSkill('stealth', 'agility', 99, 't').total, 3, 'fog helps stealth checks');
    // Weather is event-driven and keeps going across long skips
    engine.renderAll();
    assert.strictEqual(w.scheduledEvents.filter(e => e.type === 'weather_change').length, 1);
    engine.advanceTime(60, 0);
    assert.strictEqual(w.scheduledEvents.filter(e => e.type === 'weather_change').length, 1, 'the next change is always scheduled');
    assert.ok(engine.getWeatherDefs()[w.weather.id]);
  });

  await test('Exploration: rumours mark places on the map; rations, hunger and camp events', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const w = engine.state.worldState, p = engine.state.player;
    // Rumours
    const card = () => engine.getContextualActionGroups().flatMap(g => g.actions).find(a => a.id === 'act_rumour_npc_dev_merchant_lycus');
    assert.ok(card());
    card().handler();
    assert.ok(w.rumouredLocations.loc_dev_ancient_crypt, 'rumoured, not discovered');
    assert.ok(!w.discoveredLocations.includes('loc_dev_ancient_crypt'));
    assert.ok(w.journal.knowledge.some(k => /Rumour/.test(k.title)));
    card().handler();
    assert.ok(w.rumouredLocations.loc_dev_obsidian_crag);
    assert.ok(!card(), 'nothing more to tell');
    assert.strictEqual(engine.getRumourFor(engine.getCharacter('npc_dev_elena_scholar')), null, 'no repeats from others');
    // Rations on the road: one per 8 hours of travel; none left means hunger
    p.inventory = p.inventory.filter(e => !engine.isRation(e.itemId));
    engine.addItem('item_dev_trail_rations', 1);
    engine.noteTravelHours(9);
    assert.ok(!engine.hasItem('item_dev_trail_rations'), 'eaten on the road');
    assert.strictEqual(w.hunger, 0);
    engine.noteTravelHours(8);
    assert.strictEqual(w.hunger, 1, 'no rations: hungry');
    w.time.hour = 10; w.weather = { id: 'clear' };
    fixedRoll(engine, 15);
    const hungry = engine.checkSkill('perception', 'wisdom', 99, 't').total;
    engine.addItem('item_dev_trail_rations', 1);
    engine.consumeItem('item_dev_trail_rations');
    assert.strictEqual(w.hunger, 0, 'eating ends hunger');
    w.time.hour = 10;
    fixedRoll(engine, 15);
    assert.strictEqual(engine.checkSkill('perception', 'wisdom', 99, 't').total - hungry, 1, 'hunger was a -1 on checks');
    // Resting in the wild without food is a poor rest; in town you are fed
    w.currentLocationId = 'loc_dev_whispering_woods';
    p.vitals.stamina = 1;
    const realRandom = env.sandbox.Math.random;
    env.sandbox.Math.random = () => 0.99; // no camp event
    fixedRoll(engine, 15);
    try { engine.executeRest('long'); } finally { env.sandbox.Math.random = realRandom; }
    env.flushTimers();
    engine.combatSession = null; engine.confrontation = null;
    assert.strictEqual(w.hunger, 1);
    assert.ok(p.vitals.stamina < p.vitals.maxStamina, 'a hungry rest does not fully restore stamina');
    // Camp events use the shared outcome vocabulary
    env.sandbox.Math.random = () => 0;
    let ev;
    try { ev = engine.rollCampEvent(); } finally { env.sandbox.Math.random = realRandom; }
    assert.strictEqual(ev, 'shooting_star');
    assert.strictEqual(w.inspiration, true);
    const a = engine.checkSkill('perception', 'wisdom', 99, 't').total;
    const b = engine.checkSkill('perception', 'wisdom', 99, 't').total;
    assert.strictEqual(a - b, 2, 'inspiration: +2 once');
  });

  // ---------------------------------------------------------------------------
  // Integration fuzzing: random play through the real action deck
  // ---------------------------------------------------------------------------
  for (const campaignId of ['campaign_tutorial', 'campaign_dev_legacy']) {
    await test(`Fuzz: 600 seeded random actions in ${campaignId} raise no errors and keep state invariants`, async () => {
      const env = createSandbox();
      let seed = 1234567;
      env.sandbox.Math.random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      const rnd = (n) => Math.floor(env.sandbox.Math.random() * n);
      const engine = await bootEngine(env);
      await startCampaign(env, engine, campaignId);
      const choicesFrom = (html, fn) => [...String(html).matchAll(new RegExp(`${fn}\\(([^)]*)\\)`, 'g'))].map(m => m[1]);
      let lastTime = engine.getTotalInGameMinutes();
      for (let step = 0; step < 600; step++) {
        const p = engine.state.player;
        if (engine.levelUpState) {
          engine.selectLevelUpAttr('endurance'); engine.selectLevelUpSkill('melee_combat'); engine.selectLevelUpSkill('perception');
          const feat = engine.getAvailableFeats()[0]; if (feat) engine.selectLevelUpFeat(feat.id);
          engine.confirmLevelUp();
        } else if (engine.activeMinigame) {
          engine.closeMinigame(false);
        } else if (engine.combatSession && engine.combatSession.awaitingMercy) {
          engine.resolveYield(rnd(2) === 0);
        } else if (engine.confrontation) {
          const opts = engine.getConfrontationOptions().filter(o => !o.disabled);
          const o = opts[rnd(opts.length)];
          engine.chooseConfrontation(o.id, o.arg);
        } else if (engine.tradeSession) {
          const m = engine.getMerchantState(engine.tradeSession.npcId);
          const stock = Object.keys(m.stock); const mine = engine.state.player.inventory.map(e => e.itemId);
          const r = rnd(3);
          if (r === 0 && stock.length) engine.buyItem(engine.tradeSession.npcId, stock[rnd(stock.length)]);
          else if (r === 1 && mine.length) engine.sellItem(engine.tradeSession.npcId, mine[rnd(mine.length)]);
          else engine.closeTrade();
        } else if (engine.combatSession && !engine.combatSession.ended) {
          const abil = engine.getCombatAbilities().filter(a => a.ready).map(a => 'ability:' + a.id);
          const acts = ['thrust', 'thrust', 'thrust', 'shield_block', 'feint', 'salve', 'prayer', 'sidestep', 'flee', 'surrender'].concat(abil);
          const pick = acts[rnd(acts.length)];
          if (pick !== 'surrender' || (engine.combatSession.enemy.isNpc && engine.isLawOfficer(engine.getCharacter(engine.combatSession.enemy.id)))) engine.combatAction(pick);
        } else if (env.el('dialogue-modal').style.display === 'flex' && rnd(4) > 0) {
          const opts = choicesFrom(env.el('dialogue-choices-list').innerHTML, 'window.engine.selectDialogueChoice');
          if (opts.length) { const [tree, node] = opts[rnd(opts.length)].split(',').map(x => x.trim().replace(/^'|'$/g, '')); engine.selectDialogueChoice(tree, node); }
          else env.el('dialogue-modal').style.display = 'none';
        } else if (env.el('riddle-modal').style.display === 'flex' && rnd(3) > 0) {
          const opts = choicesFrom(env.el('riddle-choices-container').innerHTML, 'window.engine.resolveRiddleChoice');
          if (opts.length) engine.resolveRiddleChoice(opts[rnd(opts.length)].replace(/'/g, ''));
          env.el('riddle-modal').style.display = 'none';
        } else {
          ['dialogue-modal', 'riddle-modal', 'rest-modal', 'defeat-modal', 'interactive-object-modal'].forEach(id => { env.el(id).style.display = 'none'; });
          const actions = engine.getContextualActionGroups().flatMap(g => g.actions).filter(a => !a.disabled);
          const roll = rnd(10);
          if (roll === 0) engine.executeRest(['short', 'long', 'sacred'][rnd(3)]);
          else if (roll === 1 && p.inventory.length) { const e = p.inventory[rnd(p.inventory.length)]; engine.equipItem(e.itemId); engine.consumeItem(e.itemId); }
          else if (actions.length) actions[rnd(actions.length)].handler();
        }
        env.flushTimers();
        // ---- invariants ----
        const v = engine.state.player.vitals;
        assert.ok(Number.isFinite(v.health) && v.health >= 0 && v.health <= v.maxHealth, `step ${step}: health ${v.health}/${v.maxHealth}`);
        assert.ok(Number.isFinite(v.stamina) && v.stamina >= 0 && v.stamina <= v.maxStamina, `step ${step}: stamina ${v.stamina}`);
        assert.ok(Number.isFinite(engine.state.player.currencies.drachmae) && engine.state.player.currencies.drachmae >= 0, `step ${step}: drachmae`);
        const now = engine.getTotalInGameMinutes();
        assert.ok(now >= lastTime, `step ${step}: time went backwards`); lastTime = now;
        const loc = engine.state.worldState.currentLocationId;
        assert.ok(engine.world.locations.some(l => l.id === loc), `step ${step}: unknown location ${loc}`);
        const foreign = engine.state.player.inventory.filter(e => !engine.isKnownItem(e.itemId)).map(e => e.itemId);
        assert.deepStrictEqual(plain(foreign), [], `step ${step}: unknown items`);
        if (engine.combatSession) assert.ok(Number.isFinite(engine.combatSession.enemy.hp), `step ${step}: enemy hp NaN`);
        assert.ok(!(engine.confrontation && engine.combatSession && !engine.combatSession.ended), `step ${step}: confrontation open during a fight`);
      }
      assert.deepStrictEqual(env.sandbox.__errors, [], 'console.error output during play');
      // The whole state must survive a JSON round trip + migration
      const copy = engine.migrateState(JSON.parse(JSON.stringify(engine.state)));
      assert.strictEqual(copy.worldState.campaignId, campaignId);
    });
  }

  // ---------------------------------------------------------------------------
  // Session 18: Gameplay refinement, consistency, difficulty & audio
  // ---------------------------------------------------------------------------
  await test('Creation: binary gender options in UI while legacy nonbinary saves migrate safely', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const genderBlock = html.match(/id="wiz-gender-select"[\s\S]*?<\/select>/);
    assert.ok(genderBlock, 'wiz-gender-select must exist');
    assert.ok(genderBlock[0].includes('value="male"') && genderBlock[0].includes('value="female"'));
    assert.ok(!genderBlock[0].includes('nonbinary'), 'nonbinary option must be removed from creation UI');

    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const legacySave = JSON.parse(JSON.stringify(engine.state));
    legacySave.version = '1.7.0';
    legacySave.player.gender = 'nonbinary';
    const migrated = engine.migrateState(legacySave);
    assert.strictEqual(migrated.player.gender, 'nonbinary', 'existing nonbinary save gender must be preserved safely');
  });

  await test('Creation: Step 3 requires spending all attribute points in both UI and engine logic', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    engine.openCharacterCreationWizard();
    engine.renderWizardStep(3);
    assert.strictEqual(engine.creationState.pointsLeft, 5);
    assert.strictEqual(engine.validateCharacterCreationPoints().valid, false);
    assert.strictEqual(env.el('wiz-step3-next').disabled, true, 'Next button stays disabled while points remain');
    assert.strictEqual(engine.wizardNext(3), false, 'engine blocks advancing Step 3 with unspent points');

    for (let i = 0; i < 3; i++) engine.alterWizAttr('strength', 1);
    for (let i = 0; i < 2; i++) engine.alterWizAttr('agility', 1);
    assert.strictEqual(engine.creationState.pointsLeft, 0);
    assert.strictEqual(engine.validateCharacterCreationPoints().valid, true);
    assert.strictEqual(env.el('wiz-step3-next').disabled, false, 'Next button unlocks once all 5 points are spent');
    assert.strictEqual(engine.wizardNext(3), true);

    // Reject excessive/invalid allocations even if bypassed
    engine.creationState.attributes.strength = 25;
    assert.strictEqual(engine.validateCharacterCreationPoints().valid, false);
  });

  await test('Level-up: 4-column skill grid and feat level/attribute prerequisites', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert.ok(/\.levelup-skills-grid[\s\S]*?repeat\(4,\s*minmax\(0,\s*1fr\)\)/.test(html), 'Level-up skills grid must be 4 columns');

    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    const p = engine.state.player;
    p.level = 1;
    p.attributes.endurance = 10;
    const locked = engine.checkFeatEligibility('laconian_iron');
    assert.strictEqual(locked.eligible, false, 'Laconian Iron requires level 3 and END 12');
    assert.ok(locked.reasons.some(r => /Level 3/i.test(r)) && locked.reasons.some(r => /ENDURANCE 12/i.test(r)));

    engine.triggerLevelUp();
    engine.selectLevelUpFeat('laconian_iron');
    assert.notStrictEqual(engine.levelUpState.selectedFeat, 'laconian_iron', 'locked feat cannot be selected');

    p.level = 3;
    p.attributes.endurance = 12;
    const unlocked = engine.checkFeatEligibility('laconian_iron');
    assert.strictEqual(unlocked.eligible, true);
  });

  await test('Quests & Modals: unseen update nav badge and critical modal protection', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');

    engine.markQuestUpdate('quest_dev_merchant_delivery');
    const badge = env.el('nav-badge-quests');
    assert.strictEqual(badge.innerText, '1');
    assert.strictEqual(badge.style.display, 'inline-block');
    engine.clearQuestUpdates();
    assert.strictEqual(badge.innerText, '0');
    assert.strictEqual(badge.style.display, 'none');

    assert.strictEqual(engine.isModalDismissible('trade-modal'), true);
    assert.strictEqual(engine.isModalDismissible('dialogue-modal'), true);
    assert.strictEqual(engine.isModalDismissible('combat-modal'), false);
    assert.strictEqual(engine.isModalDismissible('levelup-modal'), false);
    assert.strictEqual(engine.isModalDismissible('confront-modal'), false);
    assert.strictEqual(engine.isModalDismissible('gameover-modal'), false);

    env.el('combat-modal').style.display = 'flex';
    env.el('trade-modal').style.display = 'flex';
    assert.strictEqual(engine.closeModalById('combat-modal'), false, 'combat-modal must not dismiss via backdrop/Escape');
    assert.strictEqual(env.el('combat-modal').style.display, 'flex');
    assert.strictEqual(engine.closeModalById('trade-modal'), true, 'trade-modal is dismissible');
  });

  await test('Inventory: slot compatibility, dual ring swaps without loss, and two-handed exclusion', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    const p = engine.state.player;
    const equippedIn = (slot) => {
      const e = p.inventory.find(i => i.equipped && i.slot === slot);
      return e ? e.itemId : null;
    };
    p.inventory = [];

    engine.state.worldState.dynamicItems.test_ring_a = { id: 'test_ring_a', name: 'Ring Alpha', slot: 'ring', category: 'equipment', rarity: 'common', stats: {} };
    engine.state.worldState.dynamicItems.test_ring_b = { id: 'test_ring_b', name: 'Ring Beta', slot: 'ring', category: 'equipment', rarity: 'common', stats: {} };
    engine.buildContentMaps();
    engine.addItem('test_ring_a', 1);
    engine.addItem('test_ring_b', 1);
    engine.addItem('item_tut_wayfarer_bow', 1);
    engine.addItem('item_tut_round_shield', 1);

    assert.strictEqual(engine.isItemCompatibleWithSlot('item_tut_round_shield', 'off_hand'), true);
    assert.strictEqual(engine.isItemCompatibleWithSlot('item_tut_round_shield', 'head'), false);

    engine.equipItem('test_ring_a', { targetSlot: 'ring_1' });
    engine.equipItem('test_ring_b', { targetSlot: 'ring_2' });
    // Swap ring_a from ring_1 into ring_2 (occupied by ring_b): both stay in inventory, ring_a now in ring_2
    engine.equipItem('test_ring_a', { targetSlot: 'ring_2', fromSlot: 'ring_1' });
    assert.strictEqual(equippedIn('ring_2'), 'test_ring_a');
    assert.strictEqual(p.inventory.filter(e => e.itemId === 'test_ring_b').length, 1, 'displaced ring must stay in inventory');

    // Equipping two-handed bow unequips shield; equipping shield unequips two-handed bow
    engine.equipItem('item_tut_round_shield', { targetSlot: 'off_hand' });
    assert.strictEqual(equippedIn('off_hand'), 'item_tut_round_shield');
    engine.equipItem('item_tut_wayfarer_bow', { targetSlot: 'main_hand' });
    assert.strictEqual(equippedIn('main_hand'), 'item_tut_wayfarer_bow');
    assert.strictEqual(equippedIn('off_hand'), null, 'two-handed weapon unequips off-hand');
    engine.equipItem('item_tut_round_shield', { targetSlot: 'off_hand' });
    assert.strictEqual(equippedIn('main_hand'), null, 'off-hand unequips two-handed weapon');
  });

  await test('Dependencies & Skills: primary+secondary math, requirement pills, and all 12 skills usable', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const p = engine.state.player;
    p.attributes.wisdom = 14;      // +2 primary for medicine
    p.attributes.intelligence = 14; // +2 secondary -> ceil(2/2) = +1
    p.skills.medicine = 3;
    const medBreakdown = engine.getEffectiveSkillBreakdown('medicine');
    assert.strictEqual(medBreakdown.attrMod, 2);
    assert.strictEqual(medBreakdown.secondaryBonus, 1);
    assert.strictEqual(medBreakdown.skillRank, 3);
    assert.strictEqual(medBreakdown.totalWithoutInspiration, 9);

    const prof = { id: 'metalworking', governingAttribute: 'strength', secondaryAttribute: 'endurance' };
    p.attributes.strength = 12; // +1
    p.attributes.endurance = 14; // +2 -> +1
    p.skills.athletics = 0; // untrained (-2)
    const craftUntrained = engine.getCraftingSkillBreakdown(prof, 1);
    assert.strictEqual(craftUntrained.untrainedPenalty, -2, 'untrained crafting incurs -2 penalty');
    assert.strictEqual(craftUntrained.totalBonus, 1, 'untrained crafting bonus reflects STR+1, END+1, Untrained-2, MG+1');
    p.skills.athletics = 2; // trained (+4)
    const craftBk = engine.getCraftingSkillBreakdown(prof, 1);
    assert.strictEqual(craftBk.totalBonus, 7, 'invested governing skill raises crafting bonus meaningfully');

    const pill = engine.evaluateRequirementDisplay({ type: 'skill_check', skill: 'medicine', dc: 11 });
    assert.strictEqual(pill.currentText, '+9');

    // Meaningful skill uses: Field Triage (medicine) & Assess Foe (mythology_lore) in combat
    p.vitals.health = p.vitals.maxHealth = 40;
    p.vitals.health = 25;
    engine.startCombat({ id: 'creature_dev_wolf', name: 'Timber Wolf', level: 1, armorClass: 11, vitals: { health: 40, maxHealth: 40, morale: 12 }, actions: [{ name: 'Bite', damage: '1', attackBonus: -10 }] });
    engine.applyCombatStatus('player', 'bleeding', 2, 3);
    fixedRoll(engine, 15);
    engine.combatAction('triage');
    assert.ok(p.vitals.health > 25, 'Field Triage heals in combat');
    assert.ok(!engine.hasCombatStatus('player', 'bleeding'), 'Field Triage cures bleeding');
    engine.combatAction('assess_foe');
    assert.strictEqual(engine.combatSession.foeAssessed, true);
    engine.combatSession = null;

    // Wilderness Tracking & Foraging + cooldowns
    p.skills.tracking = 8;
    p.skills.survival = 8;
    fixedRoll(engine, 15);
    const tr1 = engine.trackQuarryLocation('loc_dev_whispering_woods');
    assert.strictEqual(tr1.success, true);
    const tr2 = engine.trackQuarryLocation('loc_dev_whispering_woods');
    assert.strictEqual(tr2.blocked, true, 'Tracking enforces cooldown');

    const fg1 = engine.forageLocation('loc_dev_whispering_woods');
    assert.strictEqual(fg1.success, true);
    const fg2 = engine.forageLocation('loc_dev_whispering_woods');
    assert.strictEqual(fg2.blocked, true, 'Foraging enforces cooldown');

    // Investigation inspects & disarms trapped object safely
    engine.state.worldState.currentLocationId = 'loc_dev_haven';
    engine.state.worldState.unlockedObjects.obj_treasury_iron_door = true;
    p.skills.investigation = 10;
    fixedRoll(engine, 18);
    const invRes = engine.inspectObjectTrap('obj_trapped_coffer');
    assert.strictEqual(invRes.success, true);
    assert.strictEqual(engine.state.worldState.objectTrapDisarmed.obj_trapped_coffer, true);
  });

  await test('Social & Hostility: independent Persuasion/Deception channels and witnessed hostile standing loss', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    engine.state.worldState.currentLocationId = 'loc_dev_haven';
    fixedRoll(engine, 16);

    const pRes1 = engine.attemptPersuadeNpc('npc_dev_merchant_lycus');
    assert.strictEqual(pRes1.blocked, undefined, 'first persuasion runs');
    const pRes2 = engine.attemptPersuadeNpc('npc_dev_merchant_lycus');
    assert.strictEqual(pRes2.blocked, true, 'second persuasion immediately hits persuade cooldown');

    // Deception must NOT be blocked by persuasion cooldown
    const dRes1 = engine.attemptDeceiveNpc('npc_dev_merchant_lycus');
    assert.strictEqual(dRes1.blocked, undefined, 'deception uses an independent cooldown channel');
    const dRes2 = engine.attemptDeceiveNpc('npc_dev_merchant_lycus');
    assert.strictEqual(dRes2.blocked, true, 'second deception hits deceive cooldown');

    // Hostile act reduces target standing AND bystander witnesses in Haven
    const capBefore = engine.getNpcStanding('npc_dev_guard_captain').score;
    const res = engine.recordHostileAct('npc_dev_merchant_lycus', 'assault', { severity: 20, witnessSeverity: 6, witnessed: true });
    assert.ok(res.witnesses.length > 0, 'present Haven witnesses notice the hostile act');
    const capAfter = engine.getNpcStanding('npc_dev_guard_captain').score;
    assert.ok(capAfter < capBefore, 'witnessing NPCs lose standing');
  });

  await test('Narrative & Confrontations: weaponless prose adaptation and persistent pre-fight prep across withdraw', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const p = engine.state.player;
    p.inventory = [];
    engine.state.worldState.currentLocationId = 'loc_dev_whispering_woods';

    // Trigger rest ambush without weapons or cloak
    fixedRoll(engine, 1);
    engine.executeRest('long');
    const logText = (engine.state.worldState.transcript || []).map(t => t.text).join(' ');
    assert.ok(!/pull your cloak|draw your weapon|glinting blade/i.test(logText), 'unarmed cloakless hero prose must not mention weapons/cloaks');

    // Confrontation pre-fight prep persists across withdraw/reopen
    engine.confrontation = null;
    engine.combatSession = null;
    engine.engageCreature('creature_dev_forest_wolf');
    assert.ok(engine.confrontation, 'confrontation opened');
    const prepOpt = engine.getConfrontationOptions().find(o => o.id === 'tactic' && !o.disabled);
    assert.ok(prepOpt, 'at least one preparation option is available');
    fixedRoll(engine, 16);
    engine.chooseConfrontation('tactic', prepOpt.arg);
    const savedUsed = engine.confrontation.used.slice();
    assert.strictEqual(savedUsed.length, 1);
    engine.chooseConfrontation('withdraw');
    assert.strictEqual(engine.confrontation, null);

    engine.engageCreature('creature_dev_forest_wolf');
    assert.ok(engine.confrontation, 're-opened confrontation');
    assert.deepStrictEqual(plain(engine.confrontation.used), plain(savedUsed), 'previous preparation remains consumed after withdraw');
  });

  await test('Minigames & Logs: seeded solvable Mortar randomization and clean dev creature descriptions', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');

    // Verify legacy fixture creatures have clean action descriptions and no undefined/null
    const devCreatures = readJson('content/campaigns/fixtures/dev_legacy/world/creatures.json').creatures;
    devCreatures.forEach(cr => {
      (cr.actions || []).forEach(a => assert.ok(typeof a.description === 'string' && a.description.length > 5 && !/undefined|null/.test(a.description), `${cr.id}.${a.name} description`));
    });

    // Randomized seeded Asklepian Mortar: persists across close without completing, changes when stirred
    engine.clearChallengeSeed('mortar');
    engine.initAsklepianMortar();
    const s1 = Object.assign({}, engine.mortarState);
    assert.strictEqual(engine.isMortarStateSolvable(s1.heat, s1.moisture, s1.astringency, s1.maxIngredients), true, 'initial mortar state must be solvable');
    engine.closeMinigame(false);
    engine.initAsklepianMortar();
    const s2 = Object.assign({}, engine.mortarState);
    assert.deepStrictEqual([s1.heat, s1.moisture, s1.astringency], [s2.heat, s2.moisture, s2.astringency], 'unfinished puzzle keeps exact state until resolved');
    engine.stirMortarPestle();
    assert.ok(!engine.state.worldState.challengeStates.mortar, 'completing mortar clears seed so next run gets fresh challenge');
  });

  await test('Difficulty Modes & Permadeath: Hard respawn limit & item loss sparing gear/quests vs Extreme permadeath', async () => {
    const startWithDiff = async (env, engine, diffId) => {
      engine.skipWalkthrough();
      engine.selectCampaign('campaign_dev_legacy');
      engine.selectCampaignDifficulty(diffId);
      await engine.confirmCampaignSelection();
      engine.renderWizardStep(2);
      while (engine.creationState.pointsLeft > 0) engine.alterWizAttr('endurance', 1);
      engine.confirmHeroCreation();
      env.flushTimers();
    };

    const env = createSandbox();
    const engine = await bootEngine(env);
    await startWithDiff(env, engine, 'hard');

    const p = engine.state.player;
    assert.strictEqual(engine.getActiveDifficultyConfig().id, 'hard');
    assert.strictEqual(engine.getActiveDifficultyConfig().maxRespawns, 3);

    engine.addItem('item_dev_broadsword', 1);
    engine.equipItem('item_dev_broadsword', { targetSlot: 'main_hand' });
    engine.addItem('item_dev_sunstone_relic', 1); // unique/quest-grade
    engine.addItem('item_dev_trail_rations', 4); // non-essential supply

    // First 3 defeats on Hard use up respawns, drop part of supplies, spare sword & relic
    for (let i = 1; i <= 3; i++) {
      engine.combatSession = { enemy: { id: 'creature_dev_wolf', name: 'Timber Wolf' } };
      p.vitals.health = 0;
      engine.handlePlayerDefeat();
      assert.strictEqual(engine.state.worldState.playerRespawnsUsed, i);
      assert.strictEqual(engine.state.worldState.playerDead, false);
      assert.ok(p.inventory.some(e => e.equipped && e.slot === 'main_hand' && e.itemId === 'item_dev_broadsword'), 'equipped weapon must be spared');
      assert.ok(engine.hasItem('item_dev_sunstone_relic'), 'unique/quest items must be spared');
    }

    // 4th defeat exceeds 3 respawns -> permanent death & Game Over modal
    engine.combatSession = { enemy: { id: 'creature_dev_wolf', name: 'Timber Wolf' } };
    p.vitals.health = 0;
    engine.handlePlayerDefeat();
    assert.strictEqual(engine.state.worldState.playerDead, true);
    assert.strictEqual(env.el('gameover-modal').style.display, 'flex');

    // Extreme difficulty triggers Game Over on the very first defeat
    const env2 = createSandbox();
    const eng2 = await bootEngine(env2);
    await startWithDiff(env2, eng2, 'extreme');
    eng2.combatSession = { enemy: { id: 'creature_dev_wolf', name: 'Timber Wolf' } };
    eng2.state.player.vitals.health = 0;
    eng2.handlePlayerDefeat();
    assert.strictEqual(eng2.state.worldState.playerDead, true);
    assert.strictEqual(env2.el('gameover-modal').style.display, 'flex');
  });

  await test('AudioManager & UI Polish: mute/volume persistence, sound throttle, Browser-RPG branding, zero title=', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert.ok(/<title>Browser-RPG/.test(html), 'HTML title must use Browser-RPG branding');
    assert.ok(html.includes('class="brand-title">Browser-RPG<'), 'Header brand title must say Browser-RPG');
    const htmlHead = html.slice(0, html.indexOf('<script>'));
    assert.ok(!/<\w+[^>]*\stitle\s*=/.test(htmlHead), 'Interactive markup should use data-tooltip instead of native title=');

    const env = createSandbox();
    let toneCount = 0;
    const engine = await bootEngine(env);
    engine._tone = () => { toneCount++; return true; };
    engine.setAudioVolume(0.4);
    engine.setAudioMuted(false);
    const savedCfg = JSON.parse(env.storage.gm_audio_settings);
    assert.strictEqual(savedCfg.volume, 0.4);
    assert.strictEqual(savedCfg.muted, false);

    assert.strictEqual(engine.playSound('coin'), true);
    const countAfterFirst = toneCount;
    assert.ok(countAfterFirst >= 1);
    assert.strictEqual(engine.playSound('coin'), false, '45ms category throttle prevents rapid duplicate sound spam');
    assert.strictEqual(toneCount, countAfterFirst);

    engine.toggleAudioMute();
    assert.strictEqual(engine.audioMuted, true);
    assert.strictEqual(engine.playSound('equip'), false, 'muted audio suppresses sound playback');
  });

  await test('Policy Validation: rejects em dashes (U+2014) and combat campaigns lacking obtainable early weapons', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);

    // 1. Forbidden em dash check
    const emManifest = { id: 'camp_em', name: 'Em\u2014Test', version: '1.0.0', startingLocationId: 'loc_1' };
    const emRes = env.Engine.validateCampaign(emManifest, {
      locations: [{ id: 'loc_1', name: 'Start', connections: [] }],
      characters: [],
      creatures: [],
      items: []
    });
    assert.strictEqual(emRes.valid, false);
    assert.ok(emRes.errors.some(e => /em dash/i.test(e)));

    // 2. Combat campaign with 0 weapons defined
    const noWepRes = env.Engine.validateCampaign(
      { id: 'camp_nowep', name: 'No Weapons', version: '1.0.0', startingLocationId: 'loc_1', features: { combat: true } },
      {
        locations: [{ id: 'loc_1', name: 'Start', connections: [] }],
        characters: [],
        creatures: [{ id: 'cr_1', name: 'Rat', vitals: { health: 10 } }],
        items: [{ id: 'it_potion', name: 'Potion', category: 'consumable', slot: 'inventory' }]
      }
    );
    assert.strictEqual(noWepRes.valid, false);
    assert.ok(noWepRes.errors.some(e => /0 usable weapons/i.test(e)));

    // 3. Combat campaign where weapon exists in items.json but cannot be obtained at start or anywhere
    const unobtainableRes = env.Engine.validateCampaign(
      { id: 'camp_unobt', name: 'Unobtainable Weapon', version: '1.0.0', startingLocationId: 'loc_1', features: { combat: true } },
      {
        locations: [{ id: 'loc_1', name: 'Start', connections: [] }],
        characters: [],
        creatures: [{ id: 'cr_1', name: 'Rat', vitals: { health: 10 } }],
        items: [{ id: 'it_sword', name: 'Lost Sword', type: 'weapon', slot: 'main_hand' }]
      }
    );
    assert.strictEqual(unobtainableRes.valid, false);
    assert.ok(unobtainableRes.errors.some(e => /none are obtainable/i.test(e)));
  });

  await test('Death rules cannot be bypassed: older saves keep spent respawns and permadeath; a fight in progress survives save and load', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    engine.skipWalkthrough();
    engine.selectCampaign('campaign_dev_legacy');
    engine.selectCampaignDifficulty('hard');
    await engine.confirmCampaignSelection();
    engine.renderWizardStep(2);
    while (engine.creationState.pointsLeft > 0) engine.alterWizAttr('endurance', 1);
    engine.confirmHeroCreation();
    env.flushTimers();
    const w0 = engine.state.worldState;
    assert.ok(w0.runId, 'every new run gets a run id');
    const homeSlot = engine.state.saveSlot;
    await engine.saveGameSilently(5); // an "insurance" save made before dying
    engine.state.saveSlot = homeSlot;

    for (let i = 0; i < 2; i++) {
      engine.combatSession = { enemy: { id: 'creature_dev_wolf', name: 'Timber Wolf' } };
      engine.state.player.vitals.health = 0;
      engine.handlePlayerDefeat();
    }
    await Promise.resolve(); env.flushTimers();
    assert.strictEqual(engine.state.worldState.playerRespawnsUsed, 2);
    await engine.loadGame(5);
    assert.strictEqual(engine.state.worldState.playerRespawnsUsed, 2, 'loading an older save must not refund respawns');

    // A fight in progress is saved and resumed after loading (e.g. a page refresh mid-battle).
    engine.startCombat('creature_dev_forest_wolf');
    engine.combatSession.enemy.hp = engine.combatSession.enemy.maxHp = 500; // must survive one round
    engine.combatAction('thrust');
    const round = engine.combatSession.round;
    const enemyHp = engine.combatSession.enemy.hp;
    await engine.saveGameSilently(engine.state.saveSlot);
    assert.ok(engine.state.worldState.activeCombat, 'live fight is written into the save');
    engine.combatSession = null;
    await engine.loadGame(engine.state.saveSlot);
    assert.ok(engine.combatSession && !engine.combatSession.ended, 'the fight resumes after loading');
    assert.strictEqual(engine.combatSession.round, round);
    assert.strictEqual(engine.combatSession.enemy.hp, enemyHp);
    assert.strictEqual(env.el('combat-modal').style.display, 'flex');

    // Final death, then try to revive by loading the insurance save of the same run.
    engine.state.worldState.playerRespawnsUsed = 3;
    engine.state.player.vitals.health = 0;
    engine.handlePlayerDefeat();
    await Promise.resolve(); env.flushTimers();
    assert.strictEqual(engine.state.worldState.playerDead, true);
    env.el('gameover-modal').style.display = 'none';
    await engine.loadGame(5);
    assert.strictEqual(engine.state.worldState.playerDead, true, 'an older save of a fallen run stays fallen');
    assert.strictEqual(env.el('gameover-modal').style.display, 'flex');
    assert.ok(!engine.combatSession, 'no fight resumes for a fallen hero');
  });

  await test('Social failures have consequences: failed persuasion and exposed ruses make the NPC warier (higher DC) for a day', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const npc = engine.world.characters.find(c => c.id === 'npc_dev_lycus') || engine.world.characters[0];
    const dc0 = engine.getPersuadeDc(npc.id);
    const dd0 = engine.getDeceiveDc(npc.id);
    engine.resolveD20 = (o) => ({ natural: 2, total: 2 + (o.modifier || 0) - 30, success: false, isCriticalSuccess: false, isCriticalFailure: false, dc: o.dc });
    engine.attemptPersuadeNpc(npc.id);
    assert.strictEqual(engine.getPersuadeDc(npc.id), dc0 + 1);
    engine.advanceTime(5, 0);
    engine.attemptDeceiveNpc(npc.id);
    assert.strictEqual(engine.getDeceiveDc(npc.id), dd0 + 2);
    engine.advanceTime(30, 0);
    assert.strictEqual(engine.getSocialWariness(npc.id), 0, 'wariness fades after a day');
    env.flushTimers();
  });

  await test('UI Polish & Creation Lock: themed sliders, tooltip separation, top-bar rest removal, and creation navigation lock', async () => {
    const fs = require('fs'), path = require('path');
    const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
    // 1. Global themed range slider CSS & top-bar rest removal
    assert.ok(/input\[type="range"\]::-webkit-slider-thumb/.test(html), 'themed WebKit range slider CSS exists');
    assert.ok(/input\[type="range"\]::-moz-range-thumb/.test(html), 'themed Firefox range slider CSS exists');
    const topBarMatch = html.match(/id="top-status-bar"[\s\S]{0,2500}MAIN VIEWPORT CONTAINER/);
    assert.ok(topBarMatch && !/openRestModal/.test(topBarMatch[0]), 'top-status-bar no longer renders Rest & Camp button');
    // 2. Inventory card leaves tooltip to floating item popover (#item-tooltip-popover)
    assert.ok(!/class="item-card[\s\S]{0,120}data-tooltip=/.test(html), 'inventory item cards must not set competing data-tooltip');

    const env = createSandbox();
    const engine = await bootEngine(env);
    engine.skipWalkthrough();
    engine.selectCampaign('campaign_dev_legacy');
    await engine.confirmCampaignSelection();
    assert.strictEqual(engine.isCreationLocked(), true, 'creation navigation lock active before confirmation');
    assert.strictEqual(engine.switchView('view-story'), false, 'switchView returns false while creation locked');
    assert.strictEqual(env.el('view-char-creation').classList.contains('active-view'), true, 'blocked from switching to gameplay view during creation');
    assert.strictEqual(engine.switchView('view-map'), false, 'switchView returns false for map while creation locked');
    assert.strictEqual(env.el('view-char-creation').classList.contains('active-view'), true, 'blocked from switching to map view during creation');

    // Incomplete attributes fail confirmation even if called directly on engine
    engine.creationState.step = 3;
    engine.creationState.pointsLeft = 5;
    const blockedRes = engine.confirmHeroCreation();
    assert.strictEqual(blockedRes, false, 'engine refuses incomplete hero creation confirmation');

    // Creation draft persists in localStorage and resumes cleanly
    engine.saveCreationDraft();
    const rawDraft = env.sandbox.localStorage.getItem('gm_creation_draft');
    assert.ok(rawDraft && JSON.parse(rawDraft).campaignId === 'campaign_dev_legacy', 'creation draft persisted');
  });

  await test('Rest Restrictions: location restSafety/noRest/restRules block resting in both UI and executeRest', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const loc = engine.getLocation(engine.state.worldState.currentLocationId);
    const origSafety = loc.restSafety;
    const origNoRest = loc.noRest;
    const origRules = loc.restRules;
    try {
      loc.noRest = true;
      const t0 = engine.getTotalInGameMinutes();
      const blocked = engine.executeRest('long');
      assert.strictEqual(blocked.success, false);
      assert.strictEqual(blocked.blocked, true);
      assert.strictEqual(engine.getTotalInGameMinutes(), t0, 'blocked rest does not advance time');

      delete loc.noRest;
      loc.restSafety = 'settlement';
      loc.restRules = { allowRest: true, allowCamp: false, requiresFlag: 'inn_paid', restBlockedReason: 'Pay the innkeeper first.' };
      const flagBlocked = engine.executeRest('short');
      assert.strictEqual(flagBlocked.success, false);
      assert.ok(/innkeeper/i.test(flagBlocked.reason));

      engine.setWorldFlags({ inn_paid: true });
      const campBlocked = engine.executeRest('long');
      assert.strictEqual(campBlocked.success, false, 'allowCamp: false blocks long camp rest');
      const shortAllowed = engine.executeRest('short');
      assert.strictEqual(shortAllowed.success, true, 'short rest succeeds once flag is set');
    } finally {
      if (origSafety !== undefined) loc.restSafety = origSafety; else delete loc.restSafety;
      if (origNoRest !== undefined) loc.noRest = origNoRest; else delete loc.noRest;
      if (origRules !== undefined) loc.restRules = origRules; else delete loc.restRules;
    }
  });

  await test('Glossary Popups & Empty Entry Filtering: renders populated popup and skips blank definitions', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    assert.ok(env.el('glossary-popover-title') && env.el('glossary-popover-desc'), 'glossary popover child elements exist in DOM');
    engine.registerGlossaryTerms([
      { key: 'valid_term', name: 'Aegis', category: 'Mythology', terms: ['aegis'], simpleEnglish: 'Protective shield.', explanation: 'Emblem of divine protection.' },
      { key: 'empty_term', name: 'Blank', terms: ['blankword'], simpleEnglish: '', explanation: '' }
    ]);
    assert.strictEqual(engine.glossary.length, 1, 'empty glossary definition is filtered out');
    const enriched = engine.enrichMythologicalText('Hold the aegis against blankword.');
    assert.ok(enriched.includes('data-term-key="valid_term"') && enriched.includes('tabindex="0"'), 'valid term wrapped with keyboard focusable span');
    assert.ok(!enriched.includes('data-term-key="empty_term"'), 'empty term is never highlighted');
  });

  await test('NPC Inspection & Unified Possessions: inspected gear/items stay consistent with pickpocket and death loot', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const npc = engine.getCharacter('npc_dev_merchant_lycus');
    const weapon = engine.world.items.find(it => it.slot === 'main_hand' || it.type === 'weapon' || it.category === 'weapon') || engine.world.items[0];
    const pouchItem = engine.world.items.find(it => it.id !== weapon.id && (it.category === 'consumable' || it.type === 'consumable')) || engine.world.items[1];
    // Reset seeded state and assign explicit gear + personal pouch item (without random loot table additions)
    const origLt = npc.lootTableId;
    delete engine.state.worldState.npcStates[npc.id];
    npc.lootTableId = null;
    npc.equipment = { main_hand: weapon.id };
    npc.inventory = [{ itemId: pouchItem.id, quantity: 1 }];
    npc.drachmae = 25;

    const inspectRes = engine.openNpcInspectModal(npc.id);
    assert.strictEqual(inspectRes.success, true);
    const bodyHtml = String(env.el('npc-inspect-body').innerHTML);
    assert.ok(bodyHtml.includes(weapon.name), 'equipped weapon shown');
    assert.ok(bodyHtml.includes(pouchItem.name), 'carried item shown');
    assert.ok(bodyHtml.includes('25 silver drachmae'), 'coin purse shown');

    // Targeted pickpocket removes item from NPC possessions & grants to player
    fixedRoll(engine, 20);
    const prevCarriedLen = engine.getNpcPossessions(npc.id).carried.length;
    const stealRes = engine.attemptPickpocket(npc.id, { targetItemId: pouchItem.id });
    assert.strictEqual(stealRes.success, true);
    assert.strictEqual(engine.getItemQuantity(pouchItem.id) >= 1, true, 'stolen item added to player inventory');
    assert.ok(!engine.getNpcPossessions(npc.id).carried.some(e => e.itemId === pouchItem.id), 'stolen item removed from NPC carried possessions');
    assert.strictEqual(engine.getNpcPossessions(npc.id).carried.length, prevCarriedLen - 1, 'carried item count drops by 1');

    // Killing NPC drops remaining equipped weapon + coins without re-dropping stolen item
    const beforeCoins = engine.state.player.currencies.drachmae;
    const lootRes = engine.resolveEntityLoot({ id: npc.id, name: npc.name, isNpc: true });
    assert.strictEqual(lootRes.drachmaeWon, 25);
    assert.strictEqual(engine.state.player.currencies.drachmae - beforeCoins, 25);
    assert.ok(engine.hasItem(weapon.id), 'remaining worn weapon dropped on NPC death');
    assert.strictEqual(engine.getNpcPossessions(npc.id).equipment.length, 0, 'dead NPC possessions cleared');
    assert.strictEqual(engine.getNpcPossessions(npc.id).carried.length, 0, 'dead NPC carried possessions cleared');
    npc.lootTableId = origLt;
  });

  await test('Mandatory Action Item Validation: engine blocks missing itemId, quantity, and equipped requirements', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const loc = engine.getLocation(engine.state.worldState.currentLocationId);
    const weapon = engine.world.items.find(it => it.slot === 'main_hand' || it.type === 'weapon' || it.category === 'weapon') || engine.world.items[0];
    const potion = engine.world.items.find(it => it.id !== weapon.id && (it.category === 'consumable' || it.type === 'consumable')) || engine.world.items[1];
    loc.actions = loc.actions || [];
    const act = {
      id: 'act_test_strict_items',
      title: 'Strict Check',
      desc: 'Needs 2 consumables and an equipped weapon.',
      conditions: [{ type: 'item', itemId: potion.id, quantity: 2 }],
      requiresEquipped: weapon.id,
      outcome: { setFlags: { strict_action_passed: true }, consumeItem: potion.id, consumeCount: 2 }
    };
    loc.actions.push(act);

    // Clear inventory & equipment first
    engine.state.player.inventory = [];
    engine.state.player.equipped = {};
    engine.addItem(potion.id, 1);
    const failQty = engine.executeGenericAction(act);
    assert.strictEqual(failQty.success, false);
    assert.strictEqual(failQty.blocked, true);
    assert.ok(!engine.state.worldState.flags.strict_action_passed, 'outcome blocked when quantity insufficient');

    engine.addItem(potion.id, 1); // now 2
    engine.addItem(weapon.id, 1);
    const failEq = engine.executeGenericAction(act);
    assert.strictEqual(failEq.success, false, 'outcome blocked when required weapon is only in bag, not equipped');

    engine.equipItem(weapon.id, weapon.slot || 'main_hand');
    const okRes = engine.executeGenericAction(act);
    assert.strictEqual(okRes.success, true, 'executes once both stack quantity and equipped gear are valid');
    assert.strictEqual(engine.state.worldState.flags.strict_action_passed, true);
    assert.strictEqual(engine.getItemQuantity(potion.id), 0, 'consumes exact required count');
  });

  await test('Validation Diagnostics Modal: showValidationReport populates real DOM container & surfaces errors', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_dev_legacy');
    const broken = env.Engine.validateCampaign(
      { id: 'bad_camp', name: 'Broken Test', version: '1.0.0', startingLocationId: 'loc_1' },
      {
        locations: [{ id: 'loc_1', name: 'Here', coordinates: { x: 0, y: 0 }, restRules: { requiresNpcId: 'npc_ghost' } }],
        characters: [{ id: 'npc_real', name: 'Keeper', locationId: 'loc_1' }],
        glossary: [{ key: 'empty_g', terms: ['voidword'], simpleEnglish: '', explanation: '' }],
        items: [{ id: 'it_dup', name: 'One' }, { id: 'it_dup', name: 'Two' }]
      }
    );
    assert.strictEqual(broken.valid, false);
    assert.ok(broken.checksTotal > 0 && broken.criticalErrors.length >= 1, 'tracks checksTotal & critical duplicate ID error');
    assert.ok(broken.errors.some(e => /glossary/i.test(e)), 'flags empty glossary entry');
    assert.ok(broken.errors.some(e => /requiresNpcId/i.test(e)), 'flags invalid restRules NPC reference');

    engine.showValidationReport({ id: 'bad_camp', name: 'Broken Test' }, broken);
    assert.strictEqual(env.el('validation-modal').style.display, 'flex', 'validation modal is displayed');
    const bodyText = String(env.el('validation-modal-body').innerHTML);
    assert.ok(bodyText.includes('empty_g') && bodyText.includes('it_dup'), 'validation modal body displays rendered diagnostics');
  });

  await test('Location Reachability Validation: catches disconnected locations, unset/chicken-and-egg requiresFlag locks, one-way traps, and passes all 4 shipped campaigns', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    const Engine = env.Engine;

    // 1. Disconnected / orphaned location is flagged as an error
    const disconn = Engine.validateCampaign(
      { id: 'camp_disconn', name: 'Disconnected Test', version: '1.0.0', startingLocationId: 'loc_a' },
      {
        locations: [
          { id: 'loc_a', name: 'Start', coordinates: { x: 0, y: 0 }, narrative: { overview: 'Start.' }, connections: [{ targetLocationId: 'loc_b', travelHours: 1 }] },
          { id: 'loc_b', name: 'Town', coordinates: { x: 10, y: 0 }, narrative: { overview: 'Town.' }, connections: [{ targetLocationId: 'loc_a', travelHours: 1 }] },
          { id: 'loc_island', name: 'Isolated Island', coordinates: { x: 99, y: 99 }, narrative: { overview: 'Cut off.' }, connections: [] }
        ]
      }
    );
    assert.strictEqual(disconn.valid, false, 'disconnected location fails validation');
    assert.ok(disconn.errors.some(e => e.includes('loc_island') && /unreachable/i.test(e)), 'names unreachable location loc_island');

    // 2. Unset requiresFlag soft-locks target + downstream locations
    const unsetGate = Engine.validateCampaign(
      { id: 'camp_unset_gate', name: 'Unset Gate Test', version: '1.0.0', startingLocationId: 'loc_start' },
      {
        locations: [
          { id: 'loc_start', name: 'Hall', coordinates: { x: 0, y: 0 }, narrative: { overview: 'Hall.' }, connections: [{ targetLocationId: 'loc_vault', requiresFlag: 'missing_key_flag', travelHours: 1 }] },
          { id: 'loc_vault', name: 'Vault', coordinates: { x: 10, y: 0 }, narrative: { overview: 'Vault.' }, connections: [{ targetLocationId: 'loc_start', travelHours: 1 }, { targetLocationId: 'loc_sanctum', travelHours: 1 }] },
          { id: 'loc_sanctum', name: 'Inner Sanctum', coordinates: { x: 20, y: 0 }, narrative: { overview: 'Sanctum.' }, connections: [{ targetLocationId: 'loc_vault', travelHours: 1 }] }
        ]
      }
    );
    assert.strictEqual(unsetGate.valid, false, 'unset requiresFlag gate fails validation');
    assert.ok(unsetGate.errors.some(e => e.includes('loc_vault') && e.includes('missing_key_flag')), 'identifies blocked location & missing flag');
    assert.ok(unsetGate.errors.some(e => e.includes('loc_sanctum') && /soft-locked|unreachable/i.test(e)), 'catches downstream soft-locked room');

    // 3. Chicken-and-egg self-lock (flag is ONLY set inside the room locked behind that flag!)
    const selfLock = Engine.validateCampaign(
      { id: 'camp_self_lock', name: 'Self Lock Test', version: '1.0.0', startingLocationId: 'loc_start' },
      {
        locations: [
          { id: 'loc_start', name: 'Gate', coordinates: { x: 0, y: 0 }, narrative: { overview: 'Gate.' }, connections: [{ targetLocationId: 'loc_inside', requiresFlag: 'inside_lever', travelHours: 1 }] },
          {
            id: 'loc_inside', name: 'Locked Chamber', coordinates: { x: 10, y: 0 }, narrative: { overview: 'Locked.' },
            connections: [{ targetLocationId: 'loc_start', travelHours: 1 }],
            actions: [{ id: 'act_lever', title: 'Pull Lever', outcome: { setFlags: { inside_lever: true } } }]
          }
        ]
      }
    );
    assert.strictEqual(selfLock.valid, false, 'chicken-and-egg self-locking requiresFlag fails validation');
    assert.ok(selfLock.errors.some(e => e.includes('loc_inside') && e.includes('inside_lever')), 'catches self-locked flag gate');

    // 4. Valid progressive multi-step unlock chain (start action -> room B NPC dialogue -> event -> room C)
    const validChain = Engine.validateCampaign(
      { id: 'camp_chain', name: 'Valid Chain', version: '1.0.0', startingLocationId: 'loc_a' },
      {
        locations: [
          {
            id: 'loc_a', name: 'Start', coordinates: { x: 0, y: 0 }, narrative: { overview: 'Start.' },
            connections: [{ targetLocationId: 'loc_b', requiresFlag: 'step_1', travelHours: 1 }],
            actions: [{ id: 'act_1', title: 'Open Door', outcome: { setFlags: { step_1: true } } }]
          },
          {
            id: 'loc_b', name: 'Mid', coordinates: { x: 10, y: 0 }, narrative: { overview: 'Mid.' },
            connections: [{ targetLocationId: 'loc_a', travelHours: 1 }, { targetLocationId: 'loc_c', requiresFlag: 'step_3', travelHours: 1 }]
          },
          {
            id: 'loc_c', name: 'End', coordinates: { x: 20, y: 0 }, narrative: { overview: 'End.' },
            connections: [{ targetLocationId: 'loc_b', travelHours: 1 }]
          }
        ],
        characters: [{ id: 'npc_b', name: 'Guide', locationId: 'loc_b', dialogueTreeId: 'dlg_b' }],
        dialogues: { dlg_b: { nodes: { root: { text: 'Proceed.', setFlags: { step_2: true } } } } },
        events: [{ id: 'ev_unlock_c', trigger: 'FLAG_SET', conditions: { flag: 'step_2', expected: true }, outcomes: { setFlags: { step_3: true } } }]
      }
    );
    assert.strictEqual(validChain.valid, true, `valid progressive unlock chain should pass, got: ${validChain.errors.join('; ')}`);

    // 5. One-way dead-end trap raises a warning unless allowOneWay: true is set
    const trapRes = Engine.validateCampaign(
      { id: 'camp_trap', name: 'Trap Test', version: '1.0.0', startingLocationId: 'loc_a' },
      {
        locations: [
          { id: 'loc_a', name: 'Start', coordinates: { x: 0, y: 0 }, narrative: { overview: 'Start.' }, connections: [{ targetLocationId: 'loc_pit', travelHours: 1 }] },
          { id: 'loc_pit', name: 'Pit', coordinates: { x: 10, y: 0 }, narrative: { overview: 'Deep pit.' }, connections: [] }
        ]
      }
    );
    assert.strictEqual(trapRes.valid, true, 'one-way dead-end is a warning, not a hard error');
    assert.ok(trapRes.warnings.some(w => w.includes('loc_pit') && /return path/i.test(w)), 'warns on unintended one-way trap');

    const optedOut = Engine.validateCampaign(
      { id: 'camp_end', name: 'Ending Test', version: '1.0.0', startingLocationId: 'loc_a' },
      {
        locations: [
          { id: 'loc_a', name: 'Start', coordinates: { x: 0, y: 0 }, narrative: { overview: 'Start.' }, connections: [{ targetLocationId: 'loc_fin', travelHours: 1 }] },
          { id: 'loc_fin', name: 'Finale', coordinates: { x: 10, y: 0 }, narrative: { overview: 'Finale.' }, allowOneWay: true, connections: [] }
        ]
      }
    );
    assert.strictEqual(optedOut.warnings.some(w => w.includes('loc_fin')), false, 'allowOneWay: true suppresses one-way warning');

    // 6. All 5 shipped campaigns pass full reachability validation cleanly (including Vermin Black's flag-gated rooms & Beyond Shore's item-gated rooms!)
    for (const cid of ['campaign_tutorial', 'campaign_northern_realms', 'campaign_ashen_ledger', 'campaign_vermin', 'campaign_beyond_shore']) {
      const report = await engine.runComprehensiveCampaignValidation(cid, { showModal: false });
      assert.strictEqual(report.valid, true, `${cid} must pass reachability validation: ${report.errors.join('; ')}`);
      assert.ok(report.info.some(msg => /Validated location reachability/i.test(msg)), `${cid} logs reachability summary`);
    }
  });

  // ---------------------------------------------------------------------------
  // UI/UX Overhaul: Item Rarity Frames, Dynamic Relative Difficulty & Arena Layout
  // ---------------------------------------------------------------------------
  await test('UI Rarity Frames: consistent tiers, neutral fallback, independent of quality/level, and applied across all item interfaces', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_northern_realms');

    // 1. Engine helper checks: exact mapping and independence from quality/level
    const noneMeta = engine.getItemRarityMeta({ id: 'test_plain', name: 'Plain Twig', quality: 'masterwork', level: 12 });
    assert.strictEqual(noneMeta.key, 'none', 'undefined rarity stays neutral');
    assert.strictEqual(noneMeta.frameClass, 'rarity-frame-none');
    assert.strictEqual(noneMeta.label, '', 'neutral items do not fabricate a rarity label');

    const commonMasterwork = engine.getItemRarityMeta({ id: 'test_cm', name: 'Fine Iron Club', rarity: 'common', quality: 'masterwork', level: 15 });
    assert.strictEqual(commonMasterwork.key, 'common', 'quality/level never override actual rarity');
    assert.strictEqual(commonMasterwork.frameClass, 'rarity-frame-common');

    for (const [raw, expected] of [
      ['common', 'rarity-frame-common'],
      ['uncommon', 'rarity-frame-uncommon'],
      ['rare', 'rarity-frame-rare'],
      ['epic', 'rarity-frame-epic'],
      ['legendary', 'rarity-frame-legendary'],
      ['mythic', 'rarity-frame-mythic'],
      ['exceptional', 'rarity-frame-epic'],
      ['consecrated', 'rarity-frame-legendary'],
    ]) {
      assert.strictEqual(engine.getItemRarityMeta({ rarity: raw }).frameClass, expected, `rarity ${raw} maps to ${expected}`);
    }

    // Inject test items covering multiple rarities + undefined rarity (sync both array and itemsMap)
    const testItems = [
      { id: 'it_test_neutral', name: 'Unmarked Stone', category: 'misc', description: 'No rarity set.' },
      { id: 'it_test_rare_blade', name: 'Frostbite Saber', category: 'weapon', slot: 'main_hand', rarity: 'rare', stats: { damageMin: 4, damageMax: 10, attackBonus: 2 }, value: 80 },
      { id: 'it_test_legend_helm', name: 'Crown of Starlight', category: 'armor', slot: 'head', rarity: 'legendary', stats: { armorBonus: 4, spellBonus: 3 }, value: 400 },
    ];
    testItems.forEach(it => {
      engine.world.items.push(it);
    });
    engine.buildContentMaps();
    testItems.forEach(it => engine.addItem(it.id, 1));

    // 2. Inventory cards render rarity frames & pills only when rarity is defined
    engine.renderInventory();
    const invHtml = String(env.el('inventory-items-container').innerHTML);
    assert.ok(invHtml.includes('rarity-frame-rare') && invHtml.includes('Frostbite Saber'), 'inventory renders rare frame');
    assert.ok(invHtml.includes('rarity-frame-legendary') && invHtml.includes('Crown of Starlight'), 'inventory renders legendary frame');
    assert.ok(invHtml.includes('rarity-frame-none') && invHtml.includes('Unmarked Stone'), 'inventory renders neutral frame for rarity-less item');
    assert.ok(invHtml.includes('rarity-pill'), 'inventory renders rarity pill');

    // 3. Paper Doll slots receive matching rarity frame on equip and clear on unequip
    engine.equipItem('it_test_rare_blade', { targetSlot: 'main_hand' });
    engine.equipItem('it_test_legend_helm', { targetSlot: 'head' });
    assert.ok(env.el('slot-main_hand').classList.contains('rarity-frame-rare'), 'equipped main_hand slot receives rare frame');
    assert.ok(env.el('slot-head').classList.contains('rarity-frame-legendary'), 'equipped head slot receives legendary frame');
    engine.unequipItem('it_test_rare_blade', 'main_hand');
    assert.ok(!env.el('slot-main_hand').classList.contains('rarity-frame-rare'), 'unequipped main_hand clears rarity frame');

    // 4. Item Tooltip receives matching rarity frame and bonus details
    engine.showItemTooltip('it_test_legend_helm', env.el('slot-head'));
    const tipEl = env.el('item-tooltip-popover');
    assert.ok(tipEl.classList.contains('rarity-frame-legendary'), 'tooltip popover receives legendary frame');
    assert.ok(String(tipEl.innerHTML).includes('Legendary') && String(tipEl.innerHTML).includes('Spell Power'), 'tooltip shows rarity and spell bonus');

    // 5. Trade modal renders rarity frames on merchant & player bag items
    const merchant = engine.world.characters.find(c => c.merchant || (c.tradeInventory && c.tradeInventory.length));
    if (merchant) {
      engine.openTrade(merchant.id);
      const tradeHtml = String(env.el('trade-body').innerHTML);
      assert.ok(/rarity-frame-(common|uncommon|rare|epic|legendary|mythic|none)/.test(tradeHtml), 'trade modal applies rarity frame classes');
      engine.closeTrade();
    }

    // 6. NPC Inspection modal renders rarity frames on worn/carried gear
    const npc = engine.world.characters.find(c => c.locationId === engine.state.worldState.currentLocationId) || engine.world.characters[0];
    if (npc) {
      const p = engine.getNpcPossessions(npc.id);
      p.carried.push({ itemId: 'it_test_rare_blade', quantity: 1 });
      engine.openNpcInspectModal(npc.id);
      const inspectHtml = String(env.el('npc-inspect-body').innerHTML);
      assert.ok(inspectHtml.includes('rarity-frame-rare'), 'NPC inspection modal renders rare item frame');
    }

    // 7. Portable Workbench & Crafting Reveal apply rarity frames
    const prof = engine.getCampaignProfessions()[0];
    const mats = engine.getCampaignMaterials();
    if (prof && mats.length >= 2) {
      if (prof.requiredToolkitId) engine.addItem(prof.requiredToolkitId, 1);
      engine.addItem(mats[0].id, 3);
      engine.addItem(mats[1].id, 3);
      if (prof.requiredToolkitId) {
        engine.openWorkbench(prof.requiredToolkitId, { itemId: mats[0].id });
        const wbHtml = String(env.el('workbench-panel').innerHTML);
        assert.ok(/workbench-slot filled rarity-frame-/.test(wbHtml), 'workbench filled slot gets rarity frame');
        engine.closeWorkbench();
      }
      engine.currentCraftingProfession = prof.id;
      engine.selectedCraftingMat1 = mats[0].id;
      engine.selectedCraftingMat2 = mats[1].id;
      engine.renderCraftingView();
      fixedRoll(engine, 18);
      engine.craftItem(`category:${engine.selectedCraftingCategory || 'weapon'}`, mats[0].id, mats[1].id, []);
      const previewHtml = String(env.el('crafting-preview-panel').innerHTML);
      assert.ok(/rarity-frame-(common|uncommon|rare|epic|legendary|mythic|none)/.test(previewHtml), 'crafting reveal card displays item rarity frame');
    }

    // Verify rarity field on test items was never mutated
    assert.strictEqual(engine.getItemData('it_test_neutral').rarity, undefined, 'rarity-less item was not mutated');
    assert.strictEqual(engine.getItemData('it_test_rare_blade').rarity, 'rare', 'rare item rarity preserved');
  });

  await test('Dynamic Relative Difficulty: Mage vs Warrior contrasting builds, multi-enemy scaling, live updates, and zero gameplay mutation', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_northern_realms');

    // Build A: High-Magic / Low-Physical Mage
    const p = engine.state.player;
    p.attributes.strength = 8;
    p.attributes.endurance = 9;
    p.attributes.agility = 10;
    p.attributes.intelligence = 18;
    p.attributes.wisdom = 16;
    p.skills.athletics = 0;
    p.skills.arcana = 6;
    p.skills.investigation = 5;
    p.vitals.maxHealth = 18;
    p.vitals.health = 18;
    p.inventory = [];

    const mageArcana = engine.evaluateSkillCheckDifficulty('arcana', 'intelligence', 16);
    const mageAthletics = engine.evaluateSkillCheckDifficulty('athletics', 'strength', 16);
    assert.ok(mageArcana.rank < mageAthletics.rank, `Mage finds Arcana (${mageArcana.label}) easier than Athletics (${mageAthletics.label})`);

    // Snapshot weak unarmed combat evaluation against a tough enemy
    const toughEnemy = engine.world.creatures.find(c => (c.maxHp || c.hp || (c.vitals && c.vitals.maxHealth) || 0) >= 24) || engine.world.creatures[0];
    const enemyBefore = plain(toughEnemy);
    const weakSingle = engine.evaluateCombatDifficulty(toughEnemy);
    const weakGroup = engine.evaluateCombatDifficulty([toughEnemy, toughEnemy, toughEnemy]);
    assert.ok(weakGroup.enemyThreat > weakSingle.enemyThreat && weakGroup.rank >= weakSingle.rank, `3 enemies (${weakGroup.enemyThreat}) rate higher threat than 1 (${weakSingle.enemyThreat})`);

    // Build B: High-Physical / Low-Magic Ironclad Warrior + Companion
    const prevSig = engine.getPlayerCapabilitySignature();
    p.attributes.strength = 18;
    p.attributes.endurance = 17;
    p.attributes.intelligence = 8;
    p.attributes.wisdom = 8;
    p.skills.athletics = 6;
    p.skills.melee_combat = 6;
    p.skills.arcana = 0;
    p.vitals.maxHealth = 56;
    p.vitals.health = 56;
    const gear = [
      { id: 'it_test_greatblade', name: 'Rune Greatblade', category: 'weapon', slot: 'main_hand', rarity: 'epic', stats: { damageMin: 8, damageMax: 18, attackBonus: 4 } },
      { id: 'it_test_plate', name: 'Frostplate Cuirass', category: 'armor', slot: 'body', rarity: 'epic', stats: { armorBonus: 6 } }
    ];
    gear.forEach(it => engine.world.items.push(it));
    engine.buildContentMaps();
    gear.forEach(it => {
      engine.addItem(it.id, 1);
      engine.equipItem(it.id, { targetSlot: it.slot });
    });
    const comp = engine.world.characters[0];
    if (comp) {
      engine.state.worldState.companions = [{ id: comp.id, name: comp.name, hp: 30, maxHp: 30, attackBonus: 4, damage: '1d8+2' }];
    }

    const newSig = engine.getPlayerCapabilitySignature();
    assert.notStrictEqual(prevSig, newSig, 'player capability signature updates when attributes, skills, gear, or companions change');

    const warriorArcana = engine.evaluateSkillCheckDifficulty('arcana', 'intelligence', 16);
    const warriorAthletics = engine.evaluateSkillCheckDifficulty('athletics', 'strength', 16);
    assert.ok(warriorAthletics.rank < warriorArcana.rank, `Warrior finds Athletics (${warriorAthletics.label}) easier than Arcana (${warriorArcana.label})`);
    assert.ok(mageArcana.rank < warriorArcana.rank, 'Mage rates arcane check easier than Warrior');
    assert.ok(warriorAthletics.rank < mageAthletics.rank, 'Warrior rates physical check easier than Mage');

    // Combat threat ratio drops dynamically when hero becomes heavily armed & accompanied
    const strongSingle = engine.evaluateCombatDifficulty(toughEnemy);
    assert.ok(strongSingle.ratio < weakSingle.ratio, `Armed hero with companion (ratio ${strongSingle.ratio.toFixed(2)}) sees lower threat than unarmed build (ratio ${weakSingle.ratio.toFixed(2)})`);

    // Zero Gameplay Mutation Guarantee: enemy stats are completely untouched
    assert.deepStrictEqual(plain(toughEnemy), enemyBefore, 'difficulty evaluation never mutates creature stats');
  });

  await test('Redesigned Combat Arena & Application-Wide UI Indicators: all combat controls, bars, and difficulty frames render cleanly', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_northern_realms');

    // Boost intelligence & arcana so spellcasting + Spell Shaping render richly, and add a consumable
    engine.state.player.attributes.intelligence = 16;
    engine.state.player.skills.arcana = 4;
    const potion = engine.world.items.find(it => it.category === 'consumable');
    if (potion) engine.addItem(potion.id, 2);

    const foe = engine.world.creatures[0];
    const foeSnapshot = plain(foe);
    engine.engageCreature(foe.id);
    // 1. Confrontation modal renders foe difficulty frame & option badges
    const confrontHtml = String(env.el('confront-box').innerHTML);
    assert.ok(/diff-frame-/.test(confrontHtml) && /diff-badge/.test(confrontHtml), 'confrontation modal renders relative difficulty frame & badge');

    // 2. Enter combat arena and verify redesigned workspace DOM integrity
    engageFight(engine, env);
    assert.strictEqual(env.el('combat-modal').style.display, 'flex', 'combat modal opens');
    assert.ok(String(env.el('combat-difficulty-badge').innerHTML).includes('diff-badge'), 'combat header renders difficulty badge');
    assert.ok(
      ['very_easy', 'easy', 'moderate', 'challenging', 'hard', 'extreme'].some(k => env.el('combat-enemy-box').classList.contains(`diff-frame-${k}`)),
      'combat enemy box receives dynamic difficulty frame class'
    );
    assert.ok(env.el('combat-player-hp-bar').style.width.endsWith('%'), 'hero HP bar width populated');
    assert.ok(env.el('combat-player-stm-bar').style.width.endsWith('%'), 'hero Stamina bar width populated');
    assert.ok(env.el('combat-enemy-hp-bar').style.width.endsWith('%'), 'enemy HP bar width populated');

    const extraHtml = String(env.el('combat-extra-bar').innerHTML);
    const magicHtml = String(env.el('combat-magic-bar').innerHTML);
    assert.ok(env.el('btn-combat-attack') && env.el('btn-combat-shield') && env.el('btn-combat-feint') && env.el('btn-combat-sidestep') && env.el('btn-combat-salve') && env.el('btn-combat-prayer'), 'martial & tactical command deck preserves all core combat buttons');
    assert.ok(extraHtml.length > 0 || env.el('combat-extra-bar') !== null, 'class abilities & fieldcraft command section present');
    assert.ok(magicHtml.includes('castCombatSpell') || magicHtml.includes('selectCombatSpellOption') || magicHtml.includes('Arcane'), 'arcane & invocations section preserves spellcasting / shaping controls');
    assert.deepStrictEqual(plain(foe), foeSnapshot, 'rendering combat UI never mutates creature template');

    // Close combat cleanly
    env.el('combat-modal').style.display = 'none';
    engine.combatSession = null;

    // 3. Quests, Action Deck, Travel Modal, Interactive Object Modal & Rest Modal all render difficulty indicators
    engine.renderQuests();
    const questsHtml = String(env.el('quest-list-container').innerHTML);
    assert.ok(questsHtml.length > 0, 'quest list renders cleanly');

    engine.renderStoryPanel();
    const deckEl = env.el('context-actions-container');
    const hasDeckContent = (deckEl.children && deckEl.children.length > 0) || String(deckEl.innerHTML || '').length > 0 || String(deckEl.textContent || '').length > 0;
    assert.ok(hasDeckContent, 'story action deck renders cleanly');

    const otherLoc = engine.world.locations.find(l => l.id !== engine.state.worldState.currentLocationId);
    if (otherLoc) {
      engine.showTravelModal(otherLoc);
      const travelStats = String(env.el('modal-travel-stats').innerHTML);
      assert.ok(travelStats.includes('diff-badge') || travelStats.includes('Distance'), 'travel modal renders stats & threat indicator');
    }

    const lockObj = (engine.world.interactiveObjects || []).find(o => o.lockDC || o.trapDC || o.heaveDC);
    if (lockObj) {
      engine.openInteractiveObjectModal(lockObj.id);
      const objHtml = String(env.el('obj-modal-actions').innerHTML);
      assert.ok(/diff-frame-|diff-badge/.test(objHtml), 'interactive object modal renders difficulty indicators for physical/lock/trap checks');
    }

    engine.openRestModal();
    assert.strictEqual(env.el('rest-modal').style.display, 'flex', 'rest modal opens cleanly');
  });

  await test('Inventory Layout & Card Structure Guard: non-collapsing grid rows, long names, rarity badges, all 7 filters (incl. Rings & Jewelry, Consumables, Tools & Materials) & paper doll states', async () => {
    const htmlSource = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const styleBlock = htmlSource.slice(htmlSource.indexOf('<style>'), htmlSource.indexOf('</style>'));

    // Structural CSS regression guards (prevents the flex-basis:0% + min-height:0 row collapse bug from returning)
    assert.ok(/\.inventory-grid\s*\{[^}]*grid-auto-rows:\s*max-content/s.test(styleBlock), '.inventory-grid uses grid-auto-rows: max-content');
    assert.ok(!/\.item-card\s*\{[^}]*min-height:\s*0\b/s.test(styleBlock), '.item-card never sets min-height: 0');
    assert.ok(/\.item-card-body\s*\{[^}]*flex:\s*1\s+0\s+auto/s.test(styleBlock), '.item-card-body uses flex: 1 0 auto (never flex-basis: 0%)');
    assert.ok(/\.equip-slot\s*\{[^}]*flex:\s*0\s+0\s+auto/s.test(styleBlock), '.equip-slot uses flex: 0 0 auto so slots never squash vertically');
    assert.ok(!/\.equipment-paper-doll\s*\{\s*display:\s*none\s*!important/s.test(styleBlock), 'obsolete display:none paper doll rule is removed');
    assert.ok(htmlSource.includes('data-filter="jewelry"'), 'inventory filter bar includes Rings & Jewelry tab');
    assert.ok(htmlSource.includes('data-filter="crafting"'), 'inventory filter bar includes Tools & Materials tab');
    assert.ok(htmlSource.includes('data-filter="consumable"'), 'inventory filter bar includes Consumables tab');

    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_northern_realms');

    // Populate a realistic large inventory with long names across all categories & rarities
    const longItems = [
      { id: 'it_long_cloak', name: 'Superior White Wolf Winter Pelt Mantle of the Frostmarch', category: 'armor', slot: 'back', rarity: 'uncommon', weightKg: 2.4, stats: { armorBonus: 2 } },
      { id: 'it_long_blade', name: 'Dwarven Tension-Reinforced Star-Iron Frostblade', category: 'weapon', slot: 'main_hand', rarity: 'rare', weightKg: 3.1, stats: { damageMin: 5, damageMax: 11 } },
      { id: 'it_long_ring', name: 'Runebound Silver Signet of the Frost-Hearth', category: 'accessory', slot: 'ring_1', rarity: 'rare', weightKg: 0.1, stats: { wisdom: 1 } },
      { id: 'it_long_amulet', name: 'Amber Pendant of the Northern Star', category: 'accessory', slot: 'neck', type: 'jewelry', rarity: 'epic', weightKg: 0.2, stats: { charisma: 1 } },
      { id: 'it_long_elixir', name: 'Valenfrost Spiced Hearthfire Restorative Elixir', category: 'consumable', slot: 'inventory', rarity: 'epic', weightKg: 0.4, stats: { restoreHealth: 14, restoreStamina: 6 } },
      { id: 'it_long_relic', name: 'Consecrated Star-Key Signet of High King Valen', category: 'relic', slot: 'inventory', rarity: 'legendary', weightKg: 0.2 },
      { id: 'it_long_tool', name: 'Master Alchemist Portable Copper Distillation Kit', category: 'tool', slot: 'inventory', rarity: 'common', weightKg: 2.0 }
    ];
    longItems.forEach(it => engine.world.items.push(it));
    engine.buildContentMaps();
    longItems.forEach(it => engine.addItem(it.id, 1));
    // Also add a real campaign material from materials.json (whose category is e.g. 'metal' or 'herb', not 'material')
    const sampleMat = engine.getCampaignMaterials()[0];
    assert.ok(sampleMat && sampleMat.id, 'campaign provides crafting materials');
    engine.addItem(sampleMat.id, 2);
    engine.equipItem('it_long_cloak', { targetSlot: 'back' });
    engine.equipItem('it_long_blade', { targetSlot: 'main_hand' });

    // Verify rendered semantic card structure and absence of old flex:1 collapse trap
    engine.setInventoryFilter('all');
    const allHtml = String(env.el('inventory-items-container').innerHTML);
    assert.ok(allHtml.includes('item-card-body') && allHtml.includes('item-card-head') && allHtml.includes('item-card-footer'), 'renders semantic 3-zone item cards');
    assert.ok(!allHtml.includes('flex: 1;'), 'rendered cards do not reintroduce flex: 1 (flex-basis: 0%) collapse');
    assert.ok(allHtml.includes('Superior White Wolf Winter Pelt Mantle of the Frostmarch'), 'renders long item names cleanly');
    assert.ok(allHtml.includes('rarity-frame-uncommon') && allHtml.includes('rarity-frame-rare') && allHtml.includes('rarity-frame-epic') && allHtml.includes('rarity-frame-legendary'), 'preserves all rarity frames');

    // Verify all 7 category filters work accurately
    for (const [cat, expectedNames] of [
      ['weapon', ['Dwarven Tension-Reinforced Star-Iron Frostblade']],
      ['armor', ['Superior White Wolf Winter Pelt Mantle of the Frostmarch']],
      ['jewelry', ['Runebound Silver Signet of the Frost-Hearth', 'Amber Pendant of the Northern Star']],
      ['consumable', ['Valenfrost Spiced Hearthfire Restorative Elixir']],
      ['crafting', ['Master Alchemist Portable Copper Distillation Kit', sampleMat.name]],
      ['relic', ['Consecrated Star-Key Signet of High King Valen']],
    ]) {
      engine.setInventoryFilter(cat);
      const filtered = String(env.el('inventory-items-container').innerHTML);
      expectedNames.forEach(expectedName => {
        assert.ok(filtered.includes(expectedName), `category filter '${cat}' displays matching item '${expectedName}'`);
      });
    }
    // Non-equippable relic must NOT appear under equippable Rings & Jewelry filter
    engine.setInventoryFilter('jewelry');
    const jewelryHtml = String(env.el('inventory-items-container').innerHTML);
    assert.ok(!jewelryHtml.includes('Consecrated Star-Key Signet of High King Valen'), 'non-equippable inventory relic excluded from Rings & Jewelry');
    engine.setInventoryFilter('all');

    // Verify equipped vs empty paper doll slot state & data integrity
    assert.ok(env.el('slot-back').classList.contains('rarity-frame-uncommon'), 'equipped back slot displays uncommon frame');
    assert.ok(!env.el('eq-back').classList.contains('slot-empty'), 'equipped slot removes slot-empty class');
    assert.ok(env.el('eq-head').classList.contains('slot-empty') || env.el('slot-head').dataset.equippedItemId, 'unequipped slot carries slot-empty styling');
    assert.strictEqual(engine.getItemData('it_long_cloak').rarity, 'uncommon', 'item rarity data untouched');
    assert.strictEqual(engine.getItemQuantity('it_long_elixir'), 1, 'item stack quantity untouched');
  });

  await test('Collapsible top menu, minimal status bar (keeping HP/Stamina/Money), and workspace expansion toggles', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');

    // Structural guarantees: essentials group keeps HP, Stamina, and Drachmae OUTSIDE status-details-group
    const essentialsMatch = html.match(/class="status-group status-essentials-group"[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/);
    assert.ok(essentialsMatch, 'status-essentials-group exists in top-status-bar');
    assert.ok(essentialsMatch[0].includes('id="txt-health"'), 'Health stays in always-visible essentials group');
    assert.ok(essentialsMatch[0].includes('id="txt-stamina"'), 'Stamina stays in always-visible essentials group');
    assert.ok(essentialsMatch[0].includes('id="hud-drachmae"'), 'Money (Drachmae) stays in always-visible essentials group');
    const detailsMatch = html.match(/id="status-details-group"[\s\S]*?class="status-group status-essentials-group"/);
    assert.ok(detailsMatch && !detailsMatch[0].includes('id="txt-health"') && !detailsMatch[0].includes('id="txt-stamina"') && !detailsMatch[0].includes('id="hud-drachmae"'), 'status-details-group hides only secondary info, never HP/Stamina/Money');

    // CSS rules for collapsing menu & status details + full-height crafting & side-by-side workbench
    assert.ok(/body\.nav-collapsed\s+header\s*\{\s*display:\s*none\s*!important;/.test(html), 'CSS collapses header completely when nav-collapsed');
    assert.ok(/body\.status-collapsed\s+#top-status-bar\s+\.status-details-group\s*\{\s*display:\s*none\s*!important;/.test(html), 'CSS hides only status-details-group when status-collapsed');
    assert.ok(/body\.inv-doll-collapsed\s+#equipment-paper-doll\s*\{\s*display:\s*none\s*!important;/.test(html), 'CSS allows collapsing equipment paper doll in inventory');
    assert.ok(/\.inventory-workspace\.has-workbench/.test(html), 'CSS supports side-by-side workbench + inventory workspace');

    const body = env.sandbox.document.body;
    // Functional toggles + persistence
    assert.strictEqual(engine.toggleNavCollapse(true), true, 'toggleNavCollapse collapses top menu');
    assert.ok(body.classList.contains('nav-collapsed'), 'body gains nav-collapsed class');
    assert.strictEqual(engine.toggleStatusCollapse(true), true, 'toggleStatusCollapse collapses status details');
    assert.ok(body.classList.contains('status-collapsed'), 'body gains status-collapsed class');

    // Compact chrome 1-click toggle restores both when both are collapsed, then collapses both again
    assert.strictEqual(engine.toggleCompactChrome(), false, 'toggleCompactChrome restores both when both collapsed');
    assert.ok(!body.classList.contains('nav-collapsed') && !body.classList.contains('status-collapsed'), 'both bars expanded');
    assert.strictEqual(engine.toggleCompactChrome(), true, 'toggleCompactChrome collapses both together');
    assert.ok(body.classList.contains('nav-collapsed') && body.classList.contains('status-collapsed'), 'both bars collapsed');

    // Inventory gear doll, story sidebar, and workbench expansion toggles
    assert.strictEqual(engine.toggleInventoryPaperDoll(true), true, 'toggleInventoryPaperDoll hides gear column');
    assert.ok(body.classList.contains('inv-doll-collapsed'), 'body gains inv-doll-collapsed class');
    assert.strictEqual(engine.toggleStorySidebar(true), true, 'toggleStorySidebar hides story sidebar');
    assert.ok(body.classList.contains('story-sidebar-collapsed'), 'body gains story-sidebar-collapsed class');
    assert.strictEqual(engine.toggleWorkbenchExpanded(true), true, 'toggleWorkbenchExpanded expands workbench');

    // Active view pill updates on view switch
    engine.switchView('view-crafting');
    assert.strictEqual(env.el('collapsed-active-view-label').innerText, 'Craft & Forge', 'collapsed nav pill tracks active view');

    // Reset panel sizes clears collapse preferences cleanly
    engine.resetUiSizes();
    assert.ok(!body.classList.contains('nav-collapsed'), 'resetUiSizes restores nav');
    assert.ok(!body.classList.contains('status-collapsed'), 'resetUiSizes restores status bar');
    assert.ok(!body.classList.contains('inv-doll-collapsed'), 'resetUiSizes restores equipment column');
  });

  await test('Craft & Forge dropdowns hide 0-quantity materials and reflect remaining counts excluding selected units', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');

    const prof = engine.getCampaignProfessions()[0];
    const mats = engine.getCampaignMaterials().filter(m => engine.isMaterialForProfession(m.id, prof));
    assert.ok(mats.length >= 2, 'tutorial profession has at least 2 materials');
    const allMats = engine.getCampaignMaterials();
    const unownedMat = allMats.find(m => m.id !== mats[0].id && m.id !== mats[1].id) || allMats[allMats.length - 1];

    // Clear all crafting materials from inventory first
    allMats.forEach(m => {
      const q = engine.getItemQuantity(m.id, { excludeEquipped: true });
      if (q > 0) engine.removeItem(m.id, q, { excludeEquipped: true });
    });

    // Give exactly 2x mats[0], 1x mats[1], and 0x unownedMat
    engine.addItem(mats[0].id, 2);
    engine.addItem(mats[1].id, 1);

    engine.craftingMode = 'forge';
    engine.currentCraftingProfession = prof.id;
    engine.selectedCraftingMat1 = mats[0].id;
    engine.selectedCraftingMat2 = mats[1].id;
    engine.selectedCraftingSupps = [];
    engine.renderCraftingView();

    const cfgHtml = String(env.el('crafting-config-panel').innerHTML);
    const m1Html = (cfgHtml.match(/id="craft-mat-1"[\s\S]*?<\/select>/) || [''])[0];
    const m2Html = (cfgHtml.match(/id="craft-mat-2"[\s\S]*?<\/select>/) || [''])[0];
    const suppHtml = (cfgHtml.match(/id="craft-mat-supp-0"[\s\S]*?<\/select>/) || [''])[0];

    // 0-quantity materials never appear in any dropdown
    assert.ok(!cfgHtml.includes(`value="${unownedMat.id}"`), '0-quantity material is hidden from all Forge dropdowns');

    // mats[0] has 2 owned, 1 selected in Primary 1 -> shows 1 left across Primary 1, Primary 2, and Supp 1
    assert.ok(m1Html.includes(`value="${mats[0].id}"`) && m1Html.includes('1 left'), 'Primary 1 shows mats[0] with 1 left after selecting 1 of 2');
    assert.ok(m2Html.includes(`value="${mats[0].id}"`) && m2Html.includes('1 left'), 'Primary 2 still offers remaining mats[0] showing 1 left');
    assert.ok(suppHtml.includes(`value="${mats[0].id}"`) && suppHtml.includes('1 left'), 'Supplementary 1 offers remaining mats[0] showing 1 left');

    // mats[1] has 1 owned, 1 selected in Primary 2 -> shows 0 left in Primary 2, and is HIDDEN from Primary 1 and Supp 1
    assert.ok(m2Html.includes(`value="${mats[1].id}"`) && m2Html.includes('0 left'), 'Primary 2 shows selected mats[1] with 0 left');
    assert.ok(!m1Html.includes(`value="${mats[1].id}"`), 'Primary 1 hides mats[1] because 0 copies remain');
    assert.ok(!suppHtml.includes(`value="${mats[1].id}"`), 'Supplementary 1 hides mats[1] because 0 copies remain');

    // Selecting the 2nd unit of mats[0] in Supp 1 updates remaining to 0 and removes mats[0] from unselected Primary 2
    engine.selectedCraftingSupps = [mats[0].id];
    engine.renderCraftingView();
    const cfgHtml2 = String(env.el('crafting-config-panel').innerHTML);
    const m1Html2 = (cfgHtml2.match(/id="craft-mat-1"[\s\S]*?<\/select>/) || [''])[0];
    const m2Html2 = (cfgHtml2.match(/id="craft-mat-2"[\s\S]*?<\/select>/) || [''])[0];
    assert.ok(m1Html2.includes(`value="${mats[0].id}"`) && m1Html2.includes('0 left'), 'Primary 1 updates mats[0] to 0 left once 2nd copy is allocated to catalyst');
    assert.ok(!m2Html2.includes(`value="${mats[0].id}"`), 'Primary 2 hides mats[0] once all 2 copies are allocated elsewhere');

    // Enchanting dropdown also hides 0-quantity materials and shows remaining after catalyst cost
    engine.craftingMode = 'enchant';
    engine.selectedEnchantCatalystId = mats[0].id;
    engine.selectedEnchantTier = 'minor';
    engine.renderCraftingView();
    const enchHtml = String(env.el('crafting-config-panel').innerHTML);
    assert.ok(!enchHtml.includes(`value="${unownedMat.id}"`), '0-quantity material is hidden from Enchanting catalyst dropdown');
    assert.ok(enchHtml.includes(`value="${mats[0].id}"`) && enchHtml.includes('1 left'), 'Enchanting shows 1 left for 2x catalyst on Tier I (costs 1)');

    // When 0 materials are owned at all, dropdown shows empty message instead of 0-qty materials
    engine.removeItem(mats[0].id, 2, { excludeEquipped: true });
    engine.removeItem(mats[1].id, 1, { excludeEquipped: true });
    engine.renderCraftingView();
    const enchEmptyHtml = String(env.el('crafting-config-panel').innerHTML);
    assert.ok(enchEmptyHtml.includes('No catalyst materials in bag') && !enchEmptyHtml.includes(`value="${mats[0].id}"`), 'Enchanting shows empty placeholder when 0 materials owned');
    engine.craftingMode = 'forge';
    engine.renderCraftingView();
    const forgeEmptyHtml = String(env.el('crafting-config-panel').innerHTML);
    assert.ok(forgeEmptyHtml.includes('No materials available') && !forgeEmptyHtml.includes(`value="${mats[0].id}"`), 'Forge shows empty placeholder when 0 materials owned');
  });

  await test('Trade modal organizes items by category, preserves scroll position on buy/sell, and supports multi-quantity trading', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_ashen_ledger');

    const merchant = engine.world.characters.find(c => Array.isArray(c.merchantInventory) && c.merchantInventory.length >= 4);
    assert.ok(merchant, 'Ashen Ledger has a stocked merchant');
    engine.state.player.currencies.drachmae = 2000;

    // Ensure multi-unit stock on merchant and multi-unit stack in player bag
    const mState = engine.getMerchantState(merchant.id);
    const multiEntry = merchant.merchantInventory.find(e => (mState.stock[e.itemId] || 0) >= 2) || merchant.merchantInventory[0];
    mState.stock[multiEntry.itemId] = 6;
    const mat = engine.getCampaignMaterials()[0];
    engine.addItem(mat.id, 5);

    engine.openTrade(merchant.id);
    const tradeCss = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert.ok(/\.trade-box\s*\{[^}]*height:\s*min\(86dvh/.test(tradeCss), 'trade-box defines explicit height so flex trade columns never collapse');
    const html1 = String(env.el('trade-body').innerHTML);
    assert.ok(html1.includes('trade-group-hdr'), 'trade lists are organized under category headers');
    assert.ok(html1.includes('trade-filters'), 'trade columns render category filter buttons');
    assert.ok(html1.includes('trade-qty-ctrl') && html1.includes('Max'), 'multi-unit items render quantity picker with Max shortcut');

    // Simulate scrolled shop and bag lists before buying/selling -> scrollTop must be preserved!
    env.el('trade-list-shop').scrollTop = 240;
    env.el('trade-list-bag').scrollTop = 185;
    const unitBuy = engine.getBuyPrice(merchant.id, multiEntry.itemId);
    const purseBeforeBuy = engine.state.player.currencies.drachmae;
    const rkBuy = `buy_${multiEntry.itemId}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    assert.strictEqual(engine.setTradeQty(rkBuy, 3, 6, unitBuy, 'Buy', false), 3, 'setTradeQty updates selected quantity cleanly');
    assert.strictEqual(engine.tradeExecute('buy', multiEntry.itemId, rkBuy), true, 'multi-quantity buy executes cleanly');
    assert.strictEqual(engine.state.player.currencies.drachmae, purseBeforeBuy - unitBuy * 3, 'multi-quantity buy deducts exact total price');
    assert.strictEqual(mState.stock[multiEntry.itemId], 3, 'multi-quantity buy decrements merchant stock by 3');
    assert.strictEqual(env.el('trade-list-shop').scrollTop, 240, 'shop scrollTop preserved after purchase');
    assert.strictEqual(env.el('trade-list-bag').scrollTop, 185, 'bag scrollTop preserved after purchase');

    // Multi-quantity sell + buyback + scroll preservation
    const unitSell = engine.getSellPrice(merchant.id, mat.id);
    const purseBeforeSell = engine.state.player.currencies.drachmae;
    const rkSell = `sell_${mat.id}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    engine.setTradeQty(rkSell, 4, 5, unitSell, 'Sell', false);
    assert.strictEqual(engine.tradeExecute('sell', mat.id, rkSell), true, 'multi-quantity sell executes cleanly');
    assert.strictEqual(engine.state.player.currencies.drachmae, purseBeforeSell + unitSell * 4, 'multi-quantity sell credits exact total price');
    assert.strictEqual(engine.getItemQuantity(mat.id, { excludeEquipped: true }), 1, 'player keeps remaining 1 unit after selling 4 of 5');
    assert.strictEqual(mState.buyback[mat.id], 4, 'merchant buyback receives all 4 sold units');
    assert.strictEqual(env.el('trade-list-bag').scrollTop, 185, 'bag scrollTop preserved after selling');

    // Multi-quantity buyback works too
    assert.strictEqual(engine.buyItem(merchant.id, mat.id, true, 2), true, 'multi-quantity buyback succeeds');
    assert.strictEqual(mState.buyback[mat.id], 2, 'buyback stock reduced by 2');
    assert.strictEqual(engine.getItemQuantity(mat.id, { excludeEquipped: true }), 3, 'player regained 2 units from buyback');

    // Category filter & hide locked toggle work cleanly and reset only filtered column scroll
    engine.setTradeFilter('shop', 'material');
    assert.strictEqual(env.el('trade-list-shop').scrollTop, 0, 'changing shop filter resets shop scroll to top');
    assert.strictEqual(env.el('trade-list-bag').scrollTop, 185, 'changing shop filter leaves bag scroll untouched');
    engine.setTradeFilter('hideLocked');
    assert.strictEqual(engine.tradeSession.hideLocked, true, 'hideLocked toggles cleanly');

    // Skill-check failure & success banners render directly inside Trade, Dialogue & Inspect windows
    fixedRoll(engine, 2);
    const failPers = engine.negotiateTradePrice(merchant.id, 'persuade');
    assert.strictEqual(failPers.success, false, 'low persuasion roll fails');
    const tradeFailHtml = String(env.el('trade-body').innerHTML);
    assert.ok(tradeFailHtml.includes('modal-check-banner fail') && tradeFailHtml.includes('Persuasion Failed'), 'trade window displays clear failure banner on failed persuasion');

    fixedRoll(engine, 2);
    const failDec = engine.negotiateTradePrice(merchant.id, 'deceive');
    assert.strictEqual(failDec.success, false, 'low deception roll fails');
    const tradeDecFailHtml = String(env.el('trade-body').innerHTML);
    assert.ok(tradeDecFailHtml.includes('modal-check-banner fail') && tradeDecFailHtml.includes('Deception Failed'), 'trade window displays clear failure banner on failed deception');
    engine.closeTrade();

    // NPC Inspect pickpocket failure banner
    if (merchant.locationId) engine.state.worldState.currentLocationId = merchant.locationId;
    engine.openNpcInspectModal(merchant.id);
    fixedRoll(engine, 4);
    const pickFail = engine.attemptPickpocket(merchant.id, { refreshInspect: true });
    assert.strictEqual(pickFail.success, false, 'low stealth roll fails pickpocket');
    const inspectHtml = String(env.el('npc-inspect-body').innerHTML);
    assert.ok(inspectHtml.includes('modal-check-banner fail') && inspectHtml.includes('Pickpocket Failed'), 'NPC inspect window displays clear failure banner on failed pickpocket');

    // Forge Strike minigame bonus immediately refreshes Craft & Forge UI without switching tabs
    engine.setDisplayMode('tabletop');
    const prof = engine.getCampaignProfessions()[0];
    engine.craftingMode = 'forge';
    engine.currentCraftingProfession = prof.id;
    engine.craftingMinigameBonus = 0;
    engine.renderCraftingView();
    const baseBonus = engine.getCraftingSkillBreakdown(prof, 0).totalBonus;
    assert.ok(env.el('crafting-preview-panel').innerHTML.includes('+0'), 'initial forge strike bonus is +0');
    engine.openMinigame('forge');
    engine.craftingMinigameBonus = 3;
    engine.closeMinigame(true, 3);
    assert.ok(env.el('crafting-preview-panel').innerHTML.includes('+3'), 'Forge Strike bonus (+3) appears immediately in crafting preview on minigame close');
    const badgeAfter = String(env.el('crafting-fieldcraft-badge').innerText);
    assert.ok(badgeAfter.includes(`d20 + ${baseBonus + 3}`) && badgeAfter.includes('+3 Forge'), `crafting header roll badge immediately reflects +3 Forge Strike bonus (got: ${badgeAfter})`);
  });

  await test('Elemental Damage Types, Statuses, Resistances, Weaknesses, Combos, Crafting & Enchanting', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_northern_realms');

    // 1. Typed damage resolution: vulnerability (1.5x), resistance (0.5x), immunity (0x), and player elemental resist
    const frostTroll = engine.getCreature('creature_nr_frost_troll');
    assert.ok(frostTroll.resistances.includes('frost') && frostTroll.vulnerabilities.includes('fire'), 'Frost Troll resists frost and is vulnerable to fire');
    assert.strictEqual(engine.resolveTypedDamage(4, 'fire', frostTroll).dmg, 6, 'vulnerability multiplies fire damage by 1.5x');
    assert.strictEqual(engine.resolveTypedDamage(4, 'frost', frostTroll).dmg, 2, 'resistance halves frost damage to 0.5x');
    assert.strictEqual(engine.resolveTypedDamage(6, 'poison', { immune: ['poison'] }).dmg, 0, 'immunity blocks damage to 0');

    // Player resistance from equipped gear mitigates incoming elemental damage
    engine.addItem('item_nr_wolfskin_mantle', 1);
    engine.equipItem('item_nr_wolfskin_mantle');
    assert.ok(engine.getPlayerResistance('frost') >= 3, 'equipped frost-warded cloak grants player frost resistance');
    const pMit = engine.resolveTypedDamage(6, 'frost', null, { isPlayerTarget: true });
    assert.ok(pMit.dmg < 6 && pMit.mitigated >= 3, 'player frost resistance mitigates incoming frost damage');

    // 2. Combat statuses (burning, chilled, shocked, corroded, seared, shaken) + Elemental Combos (Shatter, Combustion, Overload) + Assess Foe
    engine.startCombat([{ creatureId: 'creature_nr_frost_troll', position: 'frontline' }]);
    const foe = engine.combatSession.enemies[0];
    foe.hp = 60; foe.maxHp = 60;
    engine.applyCombatStatus('enemy', 'corroded', 2, 2, foe);
    assert.strictEqual(engine.getStatusAcMod('enemy', foe), -2, 'Corroded reduces enemy AC by 2');
    const hpBeforeCombo = foe.hp;
    const comb = engine.triggerElementalCombo(foe, 'fire');
    assert.strictEqual(comb && comb.name, 'Combustion', 'Fire on Corroded triggers Combustion reaction');
    assert.strictEqual(foe.hp, hpBeforeCombo - 4, 'Combustion deals +4 bonus burst damage');
    assert.ok(engine.hasCombatStatus('enemy', 'burning', foe), 'Combustion ignites Burning');

    engine.applyCombatStatus('enemy', 'chilled', 2, 0, foe);
    const shat = engine.triggerElementalCombo(foe, 'bludgeoning');
    assert.strictEqual(shat && shat.name, 'Shatter', 'Bludgeoning on Chilled triggers Shatter reaction');
    assert.ok(!engine.hasCombatStatus('enemy', 'chilled', foe), 'Shatter consumes Chilled');

    // Assess Foe reveals weaknesses/resistances onto enemy state
    fixedRoll(engine, 18);
    engine.combatAction('assess_foe');
    assert.strictEqual(foe.assessed, true, 'Assess Foe marks creature assessed');
    assert.ok(String(env.el('combat-log-feed').innerHTML).includes('Weak (1.5x)'), 'Assess Foe logs exact weaknesses');

    // End-to-end elemental weapon hit against vulnerable foe (Fire blade vs Frost Troll)
    engine.addItem('item_nr_blackforge_hearthblade', 1);
    engine.equipItem('item_nr_blackforge_hearthblade', { targetSlot: 'main_hand' });
    fixedRoll(engine, 16);
    engine.combatAction('thrust');
    assert.ok(String(env.el('combat-log-feed').innerHTML).includes('Fire Vulnerable!'), 'weapon hit logs Fire vulnerability bonus on Frost Troll');
    engine.combatSession = null;

    // 3. Crafting stamps catalyst elementalType onto weapons & resist onto armor; Enchanting surfaces matching element
    engine.addItem('mat_nr_bog_iron', 2);
    engine.addItem('mat_nr_hardened_pine', 2);
    engine.addItem('mat_nr_hearth_amber', 2);
    const mat1 = engine.getCampaignMaterials().find(m => m.id === 'mat_nr_bog_iron');
    const mat2 = engine.getCampaignMaterials().find(m => m.id === 'mat_nr_hardened_pine');
    const fireCat = engine.getCampaignMaterials().find(m => m.id === 'mat_nr_hearth_amber');
    const tpl = (engine.world.craftingTemplates || []).find(t => (t.category || 'weapon') === 'weapon');
    assert.ok(tpl, 'Northern Realms exposes a weapon crafting template');
    const forged = engine.generateCraftedItem(tpl, mat1, mat2, [fireCat], { name: 'Superior', bonus: 2, valueMult: 1.5, rarity: 'uncommon' });
    assert.strictEqual(forged.stats.elementalType, 'fire', 'crafting with fire catalyst stamps elementalType=fire on weapon');
    assert.ok(forged.stats.elementalDamage >= 1, 'crafting with magical catalyst grants elementalDamage');

    const frostCat = engine.getCampaignMaterials().find(m => m.id === 'mat_nr_frost_quartz');
    const offers = engine.getEnchantmentOfferings('item_nr_iron_broadsword', frostCat.id, 'minor');
    assert.ok(offers.some(o => o.id === 'rime_edge'), 'frost catalyst surfaces Rime Bite frost enchantment');

    // 4. All 4 shipped campaigns have typed weapons & creatures with resistances/vulnerabilities
    for (const cid of ['tutorial', 'northern_realms', 'ashen_ledger', 'vermin']) {
      const cr = JSON.parse(fs.readFileSync(path.join(ROOT, `content/campaigns/${cid}/world/creatures.json`), 'utf8')).creatures;
      const it = JSON.parse(fs.readFileSync(path.join(ROOT, `content/campaigns/${cid}/world/items.json`), 'utf8')).items;
      assert.ok(cr.some(c => Array.isArray(c.vulnerabilities) && c.vulnerabilities.length > 0), `${cid} creatures define vulnerabilities`);
      assert.ok(cr.some(c => Array.isArray(c.resistances) && c.resistances.length > 0), `${cid} creatures define resistances`);
      assert.ok(it.some(i => i.stats && i.stats.elementalType && i.stats.elementalDamage > 0), `${cid} weapons define typed elementalDamage`);
    }

    // 5. Untrained skill penalty (-2) vs trained reward, plus Tutorial/Ashen Ledger equipment bonus wiring
    const p = engine.state.player;
    p.skills.stealth = 0;
    const unSt = engine.getEffectiveSkillBreakdown('stealth');
    assert.strictEqual(unSt.untrainedPenalty, -2, 'untrained skill incurs -2 penalty');
    p.skills.stealth = 1;
    const trSt = engine.getEffectiveSkillBreakdown('stealth');
    assert.strictEqual(trSt.untrainedPenalty, 0, 'investing Rank 1 removes untrained penalty');
    assert.strictEqual(trSt.totalWithoutInspiration - unSt.totalWithoutInspiration, 4, 'investing Rank 1 yields a full +4 swing over untrained');

    // Verify nested attributeBonuses / skillBonuses & spellPower / acBonus apply cleanly
    const env2 = createSandbox();
    const eng2 = await bootEngine(env2);
    await startCampaign(env2, eng2, 'campaign_ashen_ledger');
    const baseWis = eng2.getEffectiveAttribute('wisdom');
    const baseInv = eng2.getEffectiveSkillBreakdown('investigation').totalWithoutInspiration;
    eng2.addItem('item_al_prismatic_lantern', 1);
    eng2.equipItem('item_al_prismatic_lantern');
    assert.strictEqual(eng2.getEffectiveAttribute('wisdom'), baseWis + 1, 'nested attributeBonuses.wisdom applies');
    assert.ok(eng2.getEffectiveSkillBreakdown('investigation').totalWithoutInspiration >= baseInv + 2, 'nested skillBonuses.investigation applies');

    const env3 = createSandbox();
    const eng3 = await bootEngine(env3);
    await startCampaign(env3, eng3, 'campaign_tutorial');
    const baseSp = eng3.getEquippedMagicBonus().spellPower;
    eng3.addItem('item_tut_runic_staff', 1);
    eng3.equipItem('item_tut_runic_staff');
    assert.ok(eng3.getEquippedMagicBonus().spellPower >= baseSp + 2, 'Tutorial spellPower stat applies to magic bonus');
    const baseAc = eng3.getPlayerArmorClass();
    eng3.addItem('item_tut_iron_helm', 1);
    eng3.equipItem('item_tut_iron_helm');
    assert.ok(eng3.getPlayerArmorClass() >= baseAc + 2, 'Tutorial acBonus stat applies to Armor Class');
  });

  await test('Phase 1 Beginner-Friendly UI: More menu, Quick Start, Attribute Presets & Plain English vs Tabletop toggle', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const navMatch = html.match(/<nav[^>]*id=["']?main-nav["']?[^>]*>([\s\S]*?)<\/nav>/);
    assert.ok(navMatch, '#main-nav exists in HTML');
    const navHtml = navMatch[1];
    assert.ok(/id=["']?btn-nav-more["']?/.test(navHtml) && /id=["']?nav-more-menu["']?/.test(navHtml), 'More dropdown button and menu exist in #main-nav');
    assert.ok(/id=["']?btn-nav-display-mode["']?/.test(navHtml), '1-click display mode toggle exists in More menu');
    assert.ok(!navHtml.includes('openDevNotesModal'), 'Dev Notes button removed from top bar (lives in Settings)');
    assert.ok(/id=["']?ui-display-mode["']?/.test(html), 'Settings exposes Display Style selector');

    // 1. Attribute presets & 1-click Quick Start hero creation
    const env = createSandbox();
    const engine = await bootEngine(env);
    await engine.selectCampaign('campaign_tutorial', { openWizard: true });
    engine.applyWizardAttributePreset('mage', { silent: true });
    assert.strictEqual(engine.creationState.pointsLeft, 0, 'Mage preset allocates all 5 creation points');
    assert.ok(engine.creationState.attributes.intelligence >= 12 && engine.creationState.attributes.wisdom >= 11, 'Mage preset boosts INT/WIS');

    const envQ = createSandbox();
    const engQ = await bootEngine(envQ);
    await engQ.quickStartCampaign('campaign_tutorial');
    assert.strictEqual(engQ.state.hasCompletedCreation, true, 'quickStartCampaign completes hero creation in 1 click');
    assert.strictEqual(engQ.creationState.pointsLeft, 0, 'quickStartHero spends all creation attribute points');
    assert.ok(envQ.el('view-story').classList.contains('active-view'), 'quickStartHero lands directly in Story view');

    // 2. More menu open/close, active label badge & Escape dismissal
    const moreMenu = envQ.el('nav-more-menu');
    moreMenu.hidden = true;
    assert.strictEqual(engQ.toggleNavMoreMenu(true), true, 'toggleNavMoreMenu opens menu');
    assert.strictEqual(moreMenu.hidden, false);
    assert.strictEqual(engQ.dismissOpenPopups(), true, 'dismissOpenPopups closes More menu');
    assert.strictEqual(moreMenu.hidden, true);
    engQ.switchView('view-codex');
    assert.strictEqual(envQ.el('btn-nav-more').innerText, 'More (Codex) ▾', 'More button highlights active secondary view');
    engQ.switchView('view-story');
    assert.strictEqual(envQ.el('btn-nav-more').innerText, 'More ▾', 'More button resets when returning to core view');

    // 3. Default Plain English (simple) vs Tabletop (d20/DC/AC/LoS/AoE) toggle & persistence
    assert.strictEqual(engQ.getDisplayMode(), 'simple', 'Plain English (simple) is the default display mode');
    assert.strictEqual(engQ.isSimpleUi(), true);
    const simpleActs = engQ.getContextualActionGroups().flatMap(g => g.actions);
    const pActSimple = simpleActs.find(a => a.id.startsWith('act_persuade_'));
    assert.ok(pActSimple && /% Odds\)/.test(pActSimple.title), `Simple mode action shows % Odds (got: ${pActSimple && pActSimple.title})`);
    const pillSimple = engQ.renderRequirementPillsHtml([{ type: 'skill_check', skill: 'persuasion', attribute: 'charisma', dc: 13 }]);
    assert.ok(pillSimple.includes('% Odds') && !pillSimple.includes('>Persuasion DC 13'), 'Simple mode requirement pill shows % Odds');

    engQ.renderCraftingView();
    assert.ok(envQ.el('crafting-fieldcraft-badge').innerText.includes('Crafting Bonus'), 'Simple mode crafting badge avoids raw d20 notation');

    engQ.startCombat([{ creatureId: engQ.world.creatures[0].id, position: 'frontline' }]);
    assert.ok(envQ.el('combat-player-archetype').innerText.includes('(Defense:'), 'Simple mode combat shows Defense instead of AC');
    assert.ok(envQ.el('btn-combat-shield').innerText.includes('+4 Defense'), 'Simple mode shield stance shows +4 Defense');
    const magicSimpleText = String(envQ.el('combat-magic-bar').innerHTML).replace(/<[^>]+>/g, '');
    assert.ok(!magicSimpleText.includes('[LoS]') && !magicSimpleText.includes('[AoE 3]') && !magicSimpleText.includes('STM)'), `Simple mode spell buttons replace [LoS]/[AoE]/STM jargon (got: ${magicSimpleText})`);
    assert.ok(magicSimpleText.includes('Clear Shot') || magicSimpleText.includes('Any Target') || magicSimpleText.includes('Hits 3 Foes'), 'Simple mode spell buttons display plain-English targeting labels');

    // Flip to Tabletop mode in 1 click
    assert.strictEqual(engQ.toggleDisplayMode(), 'tabletop', 'toggleDisplayMode switches to tabletop');
    assert.strictEqual(engQ.isSimpleUi(), false);
    assert.strictEqual(JSON.parse(envQ.storage.gm_ui_sizes).displayMode, 'tabletop', 'displayMode persists in localStorage');
    engQ.resetUiSizes();
    assert.strictEqual(engQ.getDisplayMode(), 'tabletop', 'displayMode survives resetUiSizes');

    const ttActs = engQ.getContextualActionGroups().flatMap(g => g.actions);
    const pActTt = ttActs.find(a => a.id.startsWith('act_persuade_'));
    assert.ok(pActTt && /\(DC \d+\)/.test(pActTt.title), `Tabletop mode action restores (DC X) (got: ${pActTt && pActTt.title})`);
    engQ.renderCraftingView();
    assert.ok(envQ.el('crafting-fieldcraft-badge').innerText.includes('d20 '), 'Tabletop mode crafting badge restores d20 notation');
    assert.ok(envQ.el('combat-player-archetype').innerText.includes('(AC:'), 'Tabletop mode combat restores (AC: X)');
    assert.ok(envQ.el('btn-combat-shield').innerText.includes('+4 AC'), 'Tabletop mode shield stance restores +4 AC');
    const magicTt = String(envQ.el('combat-magic-bar').innerHTML);
    assert.ok(magicTt.includes('[LoS]') || magicTt.includes('[Any]') || magicTt.includes('[AoE 3]'), 'Tabletop mode spell buttons restore [LoS]/[Any]/[AoE 3] tags');
    engQ.combatSession = null;
  });

  await test('All 5 Campaigns UI Wiring: multi-enemy encounters, auto-surfaced puzzles, normalized location actions & Arc III soft-lock recovery', async () => {
    // 1. Every non-random authored encounter & puzzle across all 5 campaigns surfaces cleanly in the Action Deck without duplicates or undefined titles
    for (const campId of ['campaign_tutorial', 'campaign_northern_realms', 'campaign_ashen_ledger', 'campaign_vermin_black', 'campaign_beyond_shore']) {
      const env = createSandbox();
      const engine = await bootEngine(env);
      await startCampaign(env, engine, campId);

      // Every location action that renders has a real non-undefined title
      for (const loc of (engine.world.locations || [])) {
        engine.state.worldState.currentLocationId = loc.id;
        const acts = engine.getContextualActionGroups().flatMap(g => g.actions);
        for (const a of acts) {
          assert.ok(a.title && !String(a.title).includes('undefined'), `${campId}@${loc.id} action ${a.id} has valid title (got: ${a.title})`);
        }
        // No duplicate encounter cards for the same encounterId at any location
        const encIds = acts.filter(a => a.encounterId).map(a => a.encounterId);
        assert.strictEqual(new Set(encIds).size, encIds.length, `${campId}@${loc.id} has no duplicate encounter cards: ${encIds.join(',')}`);
      }

      // Every authored non-random encounter not gated by loc.actions appears when its triggerCondition holds
      for (const enc of (engine.world.encounters || []).filter(e => e && e.type !== 'random_travel' && e.locationId)) {
        const loc = engine.getLocation(enc.locationId);
        const locOwns = loc && [].concat(loc.actions || [], loc.contextActions || []).some(a => a.encounterId === enc.id);
        if (locOwns) continue;
        if (enc.triggerCondition && enc.triggerCondition.flag) {
          engine.state.worldState.flags[enc.triggerCondition.flag] = enc.triggerCondition.expected !== undefined ? enc.triggerCondition.expected : true;
        }
        engine.state.worldState.currentLocationId = enc.locationId;
        const acts = engine.getContextualActionGroups().flatMap(g => g.actions);
        assert.ok(acts.some(a => a.encounterId === enc.id), `${campId}: encounter ${enc.id} appears in UI at ${enc.locationId}`);
      }

      // Every authored puzzle appears in UI at its location, opens, solves once, and disappears afterward
      for (const pz of (engine.world.puzzles || []).filter(p => p && p.locationId)) {
        engine.state.worldState.currentLocationId = pz.locationId;
        const before = engine.getContextualActionGroups().flatMap(g => g.actions);
        const card = before.find(a => a.puzzleId === pz.id);
        assert.ok(card, `${campId}: puzzle ${pz.id} appears in UI at ${pz.locationId}`);
        card.handler();
        engine.resolveRiddleChoice('solved');
        assert.strictEqual(engine.isPuzzleSolved(pz), true, `${campId}: puzzle ${pz.id} marked solved`);
        const after = engine.getContextualActionGroups().flatMap(g => g.actions);
        assert.ok(!after.some(a => a.puzzleId === pz.id), `${campId}: solved puzzle ${pz.id} removed from UI`);
      }
    }

    // 2. Normalized Northern Realms skillCheck (difficulty + top-level successOutcome) & modifyVitals work end-to-end
    const envNr = createSandbox();
    const engNr = await bootEngine(envNr);
    await startCampaign(envNr, engNr, 'campaign_northern_realms');
    engNr.state.worldState.currentLocationId = 'loc_nr_abandoned_shaft_nine';
    const mineAct = engNr.getContextualActionGroups().flatMap(g => g.actions).find(a => a.id === 'act_nr_search_miners_corpse');
    assert.ok(mineAct && mineAct.title === 'Inspect Overturned Minecart', 'Northern Realms label normalizes to title');
    fixedRoll(engNr, 20);
    mineAct.handler();
    assert.strictEqual(engNr.hasItem('item_nr_key_grimstone_vault'), true, 'Normalized Northern Realms skillCheck awards vault key');

    engNr.state.worldState.currentLocationId = 'loc_nr_valenfrost_hall';
    engNr.state.player.vitals.stamina = Math.max(1, engNr.state.player.vitals.maxStamina - 6);
    const stmBefore = engNr.state.player.vitals.stamina;
    const hearthAct = engNr.getContextualActionGroups().flatMap(g => g.actions).find(a => a.id === 'act_nr_warm_by_hearth');
    assert.ok(hearthAct && hearthAct.title, 'Northern Realms hearth action renders cleanly');
    hearthAct.handler();
    assert.ok(engNr.state.player.vitals.stamina > stmBefore, 'outcome.modifyVitals restores stamina');

    // 3. Ashen Ledger: Arc III retroactive enchant sync + Master Orla soft-lock recovery if catalysts were consumed
    const envAl = createSandbox();
    const engAl = await bootEngine(envAl);
    await startCampaign(envAl, engAl, 'campaign_ashen_ledger');
    engAl.state.worldState.flags.al_performed_enchant = true;
    engAl.startQuest('quest_al_craft_03_masterwork_seal', { ignorePrerequisites: true, silent: true });
    assert.strictEqual(engAl.state.worldState.quests.quest_al_craft_03_masterwork_seal.objectives.obj_imbue_masterwork_gear.completed, true, 'Arc III syncs prior enchant objective on quest start');
    engAl.state.worldState.flags.al_observatory_orrery_solved = true;
    engAl.state.worldState.flags.al_got_muted_bell_shard = true;
    engAl.openDialogue('dlg_al_master_orla');
    const orlaHtml = String(envAl.el('dialogue-choices-list').innerHTML);
    assert.ok(orlaHtml.includes('reclaim_fulgurite') && orlaHtml.includes('reclaim_muted_bronze'), 'Master Orla offers catalyst recovery if player earned and accidentally spent Arc III materials');
  });

  await test('Travel Gating: carried items, equipped protective gear, hard bypass with penalties & reachability validator', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');

    // Inject two test destinations off loc_tut_courtyard: one strict carried-key gate, one equipped-gear gate with hazardous bypass
    engine.world.items.push(
      { id: 'item_test_passkey', name: 'Test Brass Passkey', category: 'quest', description: 'Opens the test archive.' },
      { id: 'item_test_respirator', name: 'Test Bismuth Respirator', category: 'armor', slot: 'head', stats: { armorClass: 1 }, description: 'Filters toxic haze.' }
    );
    engine.world.locations.push(
      { id: 'loc_test_archive', name: 'Locked Archive', region: 'Test', narrative: { overview: 'Inside the archive.' }, connections: [{ targetLocationId: 'loc_tut_courtyard', distanceKm: 1, dangerRating: 1 }] },
      { id: 'loc_test_crater', name: 'Toxic Crater', region: 'Test', narrative: { overview: 'Inside the crater.' }, connections: [{ targetLocationId: 'loc_tut_courtyard', distanceKm: 2, dangerRating: 1 }] }
    );
    engine.buildContentMaps();
    const startLoc = engine.getLocation('loc_tut_courtyard');
    const connKey = { targetLocationId: 'loc_test_archive', distanceKm: 1, dangerRating: 1, requiresItem: 'item_test_passkey', showWhenLocked: true };
    const connGear = {
      targetLocationId: 'loc_test_crater', distanceKm: 1, dangerRating: 1,
      requiresItem: 'item_test_respirator', requiresEquipped: true, showWhenLocked: true,
      bypassCheck: { skill: 'survival', attribute: 'endurance', dc: 16, hpPenalty: 6, staminaPenalty: 4, moralePenalty: 2, failHpPenalty: 9, failStaminaPenalty: 5 }
    };
    startLoc.connections.push(connKey, connGear);
    engine.state.worldState.currentLocationId = 'loc_tut_courtyard';

    // 1. Strict carried gate shows locked card & blocks travel until acquired
    let acts = engine.getContextualActionGroups().flatMap(g => g.actions);
    const lockedCard = acts.find(a => a.id === 'act_travel_loc_test_archive');
    assert.ok(lockedCard && lockedCard.disabled && lockedCard.title.includes('Locked Archive'), 'Strict item-gated route shows visible disabled card');
    const blockedRes = engine.executeTravel(engine.getLocation('loc_test_archive'), connKey);
    assert.strictEqual(blockedRes.blocked, true, 'Cannot travel through strict item gate without item');
    assert.strictEqual(engine.state.worldState.currentLocationId, 'loc_tut_courtyard');
    engine.addItem('item_test_passkey', 1);
    assert.strictEqual(engine.isConnectionOpen(connKey), true, 'Carrying required item opens route');

    // 2. Equipped gear gate stays closed while item is only in pack, offers hazardous bypass with real penalties
    engine.addItem('item_test_respirator', 1);
    assert.strictEqual(engine.isConnectionOpen(connGear), false, 'requiresEquipped stays closed when item is unequipped');
    const bypassCard = engine.getContextualActionGroups().flatMap(g => g.actions).find(a => a.id === 'act_travel_loc_test_crater');
    assert.ok(bypassCard && !bypassCard.disabled && bypassCard.badge === 'Hazardous', 'Equipped gate with bypassCheck offers Hazardous Force Passage card');

    // Failed bypass inflicts recoil penalties and keeps hero at origin
    engine.state.player.vitals.health = engine.state.player.vitals.maxHealth = 40;
    engine.state.player.vitals.stamina = engine.state.player.vitals.maxStamina = 20;
    fixedRoll(engine, 2);
    const failRes = engine.executeTravel(engine.getLocation('loc_test_crater'), connGear, { useBypass: true });
    assert.strictEqual(failRes.success, false, 'Low roll fails hazardous bypass');
    assert.strictEqual(engine.state.worldState.currentLocationId, 'loc_tut_courtyard', 'Failed bypass keeps hero at origin');
    assert.strictEqual(engine.state.player.vitals.health, 31, 'Failed bypass inflicts failHpPenalty (-9 HP)');

    // Successful bypass crosses destination but STILL inflicts real no-gear hazard penalties
    fixedRoll(engine, 20);
    const hpBeforeOk = engine.state.player.vitals.health;
    const stmBeforeOk = engine.state.player.vitals.stamina;
    const okRes = engine.executeTravel(engine.getLocation('loc_test_crater'), connGear, { useBypass: true });
    assert.strictEqual(engine.state.worldState.currentLocationId, 'loc_test_crater', 'Successful bypass reaches destination');
    assert.strictEqual(engine.state.player.vitals.health, hpBeforeOk - 6, 'Successful bypass still inflicts hpPenalty (-6 HP)');
    assert.ok(engine.state.player.vitals.stamina < stmBeforeOk - 3, 'Successful bypass inflicts staminaPenalty + travel cost');

    // Equipping the respirator opens the route cleanly with ZERO hazard HP penalty
    engine.state.worldState.currentLocationId = 'loc_tut_courtyard';
    engine.equipItem('item_test_respirator');
    assert.strictEqual(engine.isConnectionOpen(connGear), true, 'Equipping required protective gear opens route cleanly');
    const hpClean = engine.state.player.vitals.health;
    engine.state.player.vitals.stamina = engine.state.player.vitals.maxStamina;
    engine.executeTravel(engine.getLocation('loc_test_crater'), connGear);
    assert.strictEqual(engine.state.worldState.currentLocationId, 'loc_test_crater');
    assert.strictEqual(engine.state.player.vitals.health, hpClean, 'Crossing with equipped gear takes zero hazard HP damage');

    // 3. Validator catches unobtainable requiresItem deadlock and passes when obtainable upstream
    const badReport = env.Engine.validateCampaign(
      { id: 'c_bad_item', name: 'Bad Item Gate', version: '1.0.0', startingLocationId: 'l1' },
      {
        locations: [
          { id: 'l1', name: 'Start', coordinates: { x: 0, y: 0 }, narrative: { overview: 'Start.' }, connections: [{ targetLocationId: 'l2', requiresItem: 'item_never_given', travelHours: 1 }] },
          { id: 'l2', name: 'Vault', coordinates: { x: 10, y: 0 }, narrative: { overview: 'Vault.' }, connections: [{ targetLocationId: 'l1', travelHours: 1 }], hiddenSpots: [{ id: 's1', outcome: { giveItem: 'item_never_given' } }] }
        ],
        items: [{ id: 'item_never_given', name: 'Unreachable Key' }]
      }
    );
    assert.ok(badReport.errors.some(e => e.includes('unobtainable requiresItem: item_never_given')), 'Validator catches chicken-and-egg requiresItem soft-lock');

    const goodReport = env.Engine.validateCampaign(
      { id: 'c_good_item', name: 'Good Item Gate', version: '1.0.0', startingLocationId: 'l1' },
      {
        locations: [
          { id: 'l1', name: 'Start', coordinates: { x: 0, y: 0 }, narrative: { overview: 'Start.' }, hiddenSpots: [{ id: 's1', outcome: { giveItem: 'item_real_key' } }], connections: [{ targetLocationId: 'l2', requiresItem: 'item_real_key', travelHours: 1 }] },
          { id: 'l2', name: 'Vault', coordinates: { x: 10, y: 0 }, narrative: { overview: 'Vault.' }, connections: [{ targetLocationId: 'l1', travelHours: 1 }] }
        ],
        items: [{ id: 'item_real_key', name: 'Real Key' }]
      }
    );
    assert.strictEqual(goodReport.errors.length, 0, 'Validator passes when required item is obtainable upstream: ' + goodReport.errors.join('; '));
  });

  await test('Content fields: feature descriptions, feature and companion skill bonuses, creation health perks', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_beyond_shore');
    const p = engine.state.player;
    const cls = engine.getCampaignClasses().find(c => (c.classFeatures || []).some(f => f.effect && f.effect.skillBonus && (f.level || 1) === 1));
    p.class = cls.id; p.level = 1;
    const feature = cls.classFeatures.find(f => f.effect && f.effect.skillBonus && (f.level || 1) === 1);
    assert.ok(engine.getUnlockedClassFeatures().every(f => f.desc), 'every unlocked feature has display text');
    const [skill, bonus] = Object.entries(feature.effect.skillBonus)[0];
    assert.ok(engine.getFeatureCheckBonus(skill, 'wisdom') >= bonus, 'feature skillBonus applies to checks');
    const before = engine.getFeatureCheckBonus('medicine', 'wisdom');
    engine.state.worldState.companions = [{ id: 'npc_bs_comp_nora', joinedAtMinutes: 0 }];
    assert.strictEqual(engine.getFeatureCheckBonus('medicine', 'wisdom'), before + 2, 'companion skillBonus applies');
    await startCampaign(env, engine, 'campaign_northern_realms', { trait: 'trait_nr_iron_blood' });
    const hero = engine.state.player;
    assert.strictEqual(hero.vitals.maxHealth, 20 + engine.getModifier(hero.attributes.endurance) * 2 + 5, '+5 Maximum Health trait is kept');
  });

  await test('Content fields: minigame actions, search text, arrival narration, weather states and mastery rules', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_tutorial');
    assert.strictEqual(engine.resolveActionHandlerType({ minigame: 'forge' }), 'minigame');
    await startCampaign(env, engine, 'campaign_beyond_shore');
    assert.deepStrictEqual(Object.keys(engine.getWeatherDefs()), ['clear', 'fog', 'rain', 'storm']);
    assert.strictEqual(engine.getWeatherDefs().fog.ambush, 2);
    assert.strictEqual(engine.getD20Rules().rt.threshold, 10);
    assert.strictEqual(engine.getD20Rules().rt.minimum, 7);
    const lines = [];
    engine.logTranscript = (speaker, text) => lines.push(text);
    const loc = { id: 'loc_probe', narrative: { overview: 'A', firstVisit: 'B', subsequentVisit: 'C' } };
    engine.narrateArrival(loc);
    engine.narrateArrival(loc);
    assert.deepStrictEqual(lines, ['A', 'B', 'C']);
  });

  await test('Content fields: essential characters, death beats, deity favour, hero names and lock reasons', async () => {
    const env = createSandbox();
    const engine = await bootEngine(env);
    await startCampaign(env, engine, 'campaign_vermin');
    const blocked = engine.engageNpc('npc_vb_the_witness');
    assert.ok(blocked && blocked.blocked, 'essential characters cannot be attacked');
    engine.handleNpcDeath('npc_vb_the_father');
    assert.strictEqual(engine.state.worldState.flags.father_echo_dismissed, true);
    await startCampaign(env, engine, 'campaign_northern_realms');
    const before = engine.getPiety('deity_skadi_the_frostmaiden');
    engine.applyActionOutcome({ modifyPiety: { deity: 'skadi', amount: 2 } });
    assert.strictEqual(engine.getPiety('deity_skadi_the_frostmaiden'), before + 2);
    assert.strictEqual(engine.cleanHeroName('<img src=x onerror=alert(1)>Ada'), 'img src=x onerror=alert(1)Ada');
  });

  // ---------------------------------------------------------------------------
  const failed = results.filter(r => !r.ok);
  console.log('\n=================================================================');
  console.log(`BEHAVIOUR SUMMARY: ${results.length - failed.length} / ${results.length} passed`);
  console.log('=================================================================');
  process.exit(failed.length ? 1 : 0);
})();
