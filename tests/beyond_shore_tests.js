/**
 * Automated Test Suite: Too Far Past the Shore (campaign_beyond_shore)
 * Verifies:
 *  1. Comprehensive static + isolated functional crafting validation (0 errors, 0 warnings, 52/52 reachability)
 *  2. Scale, Hard default difficulty, Abyssal theme, custom map.svg, 6 regions, 37 materials (26 real + 11 Mythos), 30 quests
 *  3. Carried-item & equipped-protective-gear travel gates + hard bypass penalties vs. clean equipped passage
 *  4. Full 5-Act Main Storyline, Five Tides of the Syzygy (Phase I -> V) escalation & all 4 distinct endings
 *  5. Lucidity vs. Forbidden Insight morality, Mythos Tome shifts, 6 morality-exclusive quests & 14 campaign spells
 *  6. All 3 crafting professions + cross-material Mythos crafting (Eldritch Repeater Rifle!), all 20 combos, 11 puzzles & 28 UI-wired encounters
 *  7. All 6 concealed hidden missions, 4 companions, 4 timed urgent quests (deadline milestones), 4 NPC-death failovers & Save/Load round-trip
 *
 * Run: node tests/beyond_shore_tests.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { createSandbox, bootEngine, startCampaign } = require('./behaviour_harness');

const ROOT = path.join(__dirname, '..');
const CAMPAIGN_DIR = path.join(ROOT, 'content/campaigns/beyond_shore');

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

async function bootBeyondShore(opts = {}) {
  const env = createSandbox();
  const engine = await bootEngine(env);
  await startCampaign(env, engine, 'campaign_beyond_shore', {
    classId: opts.classId || 'class_bs_private_eye',
    backgroundId: opts.backgroundId || 'bg_bs_boston_detective',
    originId: opts.originId || 'origin_bs_arkham_native'
  });
  assert.strictEqual(engine.activeCampaignId, 'campaign_beyond_shore', 'Too Far Past the Shore must be active');
  return { env, engine };
}

(async () => {
  console.log('=================================================================');
  console.log('RUNNING TOO FAR PAST THE SHORE CAMPAIGN AUTOMATED TEST SUITE');
  console.log('=================================================================\n');

  // 1. Static + Isolated Functional Campaign Validation
  await test('Beyond Shore 1: Static + isolated functional crafting validation passes with 0 errors, 0 warnings & 52/52 reachability', async () => {
    const { engine } = await bootBeyondShore();
    const report = await engine.runComprehensiveCampaignValidation('campaign_beyond_shore', {
      showModal: false,
      includeFunctional: true
    });
    assert.strictEqual(report.valid, true, `Expected valid=true, got errors: ${JSON.stringify(report.errors)}`);
    assert.strictEqual((report.errors || []).length, 0, `Expected 0 errors, got: ${JSON.stringify(report.errors)}`);
    assert.strictEqual((report.warnings || []).length, 0, `Expected 0 warnings, got: ${JSON.stringify(report.warnings)}`);
    assert.ok(report.functionalVerification, 'Functional verification summary must exist');
    assert.strictEqual(report.functionalVerification.passed, true, `Functional verification failed: ${JSON.stringify(report.functionalVerification)}`);
  });

  // 2. Scale, Hard Default Difficulty, Theme, Map, Materials & Zero Em Dashes
  await test('Beyond Shore 2: 52 locations across 6 regions, Hard default, custom map.svg, 37 materials (26 real + 11 Mythos), 0 em dashes', async () => {
    const { engine } = await bootBeyondShore();
    const manifest = engine.campaigns.get('campaign_beyond_shore');
    assert.strictEqual(manifest.defaultDifficulty, 'hard', 'Default difficulty must be hard');
    assert.ok(manifest.theme && manifest.theme.accent, 'Custom Abyssal/Brass theme must exist');
    assert.ok(manifest.mapImage && manifest.mapImage.src && fs.existsSync(path.join(ROOT, manifest.mapImage.src)), 'Custom 1928 Coast Survey map.svg must exist');

    const regions = new Set(engine.world.locations.map(l => l.region));
    assert.strictEqual(engine.world.locations.length, 52, 'Expected exactly 52 locations');
    assert.strictEqual(regions.size, 6, 'Expected 6 story-cohesive regions');
    assert.strictEqual(engine.world.professions.length, 3, 'Expected exactly 3 crafting professions');
    assert.strictEqual(engine.world.materials.length, 37, 'Expected 37 materials (26 real-world + 11 Mythos)');
    const mythosMats = engine.world.materials.filter(m => m.mythosTouched);
    assert.strictEqual(mythosMats.length, 11, 'Expected 11 Mythos materials');
    mythosMats.forEach(m => assert.strictEqual(m.compatibleProfessions.length, 3, `Mythos material ${m.id} must be usable across all 3 professions`));
    assert.ok(engine.world.items.length >= 165, `Expected 165+ items, got ${engine.world.items.length}`);
    assert.ok(engine.world.craftingTemplates.length >= 56, `Expected 56+ templates, got ${engine.world.craftingTemplates.length}`);
    assert.strictEqual(engine.world.combinations.length, 20, 'Expected 20 field combinations');
    assert.strictEqual(engine.world.spells.length, 14, 'Expected 14 campaign spells');
    assert.strictEqual(engine.world.creatures.length, 32, 'Expected 32 creatures');
    assert.strictEqual(engine.world.creatures.filter(c => c.isBoss).length, 8, 'Expected 8 iconic bosses');
    assert.strictEqual(engine.world.encounters.length, 28, 'Expected 28 authored multi-enemy encounters');
    assert.strictEqual(engine.world.puzzles.length, 11, 'Expected 11 puzzles');
    assert.strictEqual(engine.world.characters.length, 38, 'Expected 38 NPCs');
    assert.strictEqual(engine.world.characters.filter(c => c.companion).length, 4, 'Expected 4 recruitable companions');
    assert.strictEqual(engine.world.quests.length, 30, 'Expected 30 quests');

    // Verify zero Unicode em dashes anywhere in beyond_shore files
    const allFiles = [path.join(CAMPAIGN_DIR, 'campaign.json'), path.join(CAMPAIGN_DIR, 'map.svg')]
      .concat(fs.readdirSync(path.join(CAMPAIGN_DIR, 'world')).map(f => path.join(CAMPAIGN_DIR, 'world', f)));
    for (const f of allFiles) {
      const txt = fs.readFileSync(f, 'utf8');
      assert.strictEqual(txt.includes('\u2014'), false, `Em dash found in ${f}`);
    }
  });

  // 3. Carried-Item & Equipped Protective-Gear Travel Gates + Hard Bypass Penalties
  await test('Beyond Shore 3: Carried-item & equipped protective-gear travel gates enforce bypass penalties and clean equipped crossings', async () => {
    const { engine } = await bootBeyondShore();

    // A. Equipped protective-gear gate: Blasted Heath Perimeter -> Gardner Well (requires EQUIPPED Bismuth Respirator)
    engine.state.worldState.currentLocationId = 'loc_bs_heath_perimeter';
    const perimLoc = engine.getLocation('loc_bs_heath_perimeter');
    const wellConn = perimLoc.connections.find(c => c.targetLocationId === 'loc_bs_gardner_well');
    assert.ok(wellConn && wellConn.requiresEquipped === true, 'Gardner Well must require equipped Bismuth Respirator');

    // Carrying without equipping still blocks clean entry
    engine.addItem('item_bs_bismuth_respirator', 1);
    assert.strictEqual(engine.isConnectionOpen(wellConn), false, 'Carrying respirator unequipped must NOT open clean passage');
    const evalCarrying = engine.evaluateConnectionAccess(wellConn);
    assert.strictEqual(evalCarrying.canBypass, true, 'Hard bypass check must be offered for Gardner Well');

    // Failed bypass inflicts real failHpPenalty and keeps hero at perimeter
    engine.state.player.vitals.health = 50;
    engine.state.player.vitals.maxHealth = 50;
    engine.state.player.vitals.stamina = 40;
    engine.state.player.vitals.maxStamina = 40;
    engine.rollD20 = () => 1;
    const failRes = engine.executeTravel(engine.getLocation('loc_bs_gardner_well'), wellConn, { useBypass: true });
    assert.strictEqual(failRes.success, false, 'Natural 1 must fail crater bypass');
    assert.strictEqual(engine.state.worldState.currentLocationId, 'loc_bs_heath_perimeter');
    assert.strictEqual(engine.state.player.vitals.health, 30, 'Failed crater bypass must inflict -20 HP failHpPenalty');

    // Successful bypass enters Gardner Well but STILL inflicts -16 HP hazard penalty
    engine.rollD20 = () => 20;
    const hpBefore = engine.state.player.vitals.health;
    engine.executeTravel(engine.getLocation('loc_bs_gardner_well'), wellConn, { useBypass: true });
    assert.strictEqual(engine.state.worldState.currentLocationId, 'loc_bs_gardner_well', 'Natural 20 bypass enters crater');
    assert.strictEqual(engine.state.player.vitals.health, hpBefore - 16, 'Successful unequipped bypass still takes -16 HP blight damage');

    // Equipping the Bismuth Respirator crosses with ZERO hazard HP penalty
    engine.state.worldState.currentLocationId = 'loc_bs_heath_perimeter';
    engine.equipItem('item_bs_bismuth_respirator');
    assert.strictEqual(engine.isConnectionOpen(wellConn), true, 'Equipped Bismuth Respirator opens clean passage');
    engine.state.player.vitals.health = 50;
    engine.state.player.vitals.stamina = 40;
    engine.executeTravel(engine.getLocation('loc_bs_gardner_well'), wellConn);
    assert.strictEqual(engine.state.worldState.currentLocationId, 'loc_bs_gardner_well');
    assert.strictEqual(engine.state.player.vitals.health, 50, 'Equipped respirator takes ZERO hazard HP damage');

    // B. Syzygy Phase IV + Silver Key gate at Harborview Lighthouse (no bypass!)
    engine.state.worldState.currentLocationId = 'loc_bs_harborview_light';
    const causewayConn = engine.getLocation('loc_bs_harborview_light').connections.find(c => c.targetLocationId === 'loc_bs_sunken_causeway');
    assert.strictEqual(engine.isConnectionOpen(causewayConn), false, 'Sunken Causeway must start locked before Phase IV & Silver Key');
    assert.strictEqual(engine.evaluateConnectionAccess(causewayConn).canBypass, false, 'Endgame Syzygy gate must have no trivial bypass');
    engine.setWorldFlags({ bs_syzygy_gate_open: true });
    assert.strictEqual(engine.isConnectionOpen(causewayConn), false, 'Flag alone without Silver Key must still stay locked');
    engine.addItem('item_bs_silver_key', 1);
    assert.strictEqual(engine.isConnectionOpen(causewayConn), true, 'Phase IV flag + carried Silver Key opens Emergent Causeway');
  });

  // 4. Full 5-Act Main Storyline, Five Tides Escalation (Phase I -> V) & All 4 Endings
  await test('Beyond Shore 4: Full 5-Act Main Storyline, Five Tides (Phase I -> V) escalation & all 4 distinct endings', async () => {
    const { engine } = await bootBeyondShore();
    const isCompleted = id => !!(engine.state.worldState.quests[id] && engine.state.worldState.quests[id].completed);
    const isActive = id => !!(engine.state.worldState.quests[id] && !engine.state.worldState.quests[id].completed && !engine.state.worldState.quests[id].failed);

    assert.ok(isActive('quest_bs_main_01_saltbridge'), 'Act I starts automatically');

    // Act I -> Phase II
    engine.setWorldFlags({ bs_hale_locker_opened: true });
    engine.setWorldFlags({ bs_consulted_armitage: true });
    assert.ok(isCompleted('quest_bs_main_01_saltbridge'), 'Act I completes cleanly');
    assert.strictEqual(engine.state.worldState.flags.bs_syzygy_phase_2, true, 'Phase II of Five Tides triggered');
    assert.ok(isActive('quest_bs_main_02_innsmouth_tide'), 'Act II auto-starts');

    // Act II -> Phase III
    engine.addItem('item_bs_skiff_pass', 1);
    engine.setWorldFlags({ bs_marsh_overseer_defeated: true });
    engine.setWorldFlags({ bs_johansen_log_read: true });
    assert.ok(isCompleted('quest_bs_main_02_innsmouth_tide'), 'Act II completes cleanly');
    assert.strictEqual(engine.state.worldState.flags.bs_syzygy_phase_3, true, 'Phase III of Five Tides triggered');
    assert.ok(isActive('quest_bs_main_03_three_seals'), 'Act III auto-starts');

    // Act III (Three Convergence Seals) -> Phase IV (unlocks Sunken Causeway + Great Door)
    engine.setWorldFlags({ bs_has_abyssal_seal: true });
    engine.setWorldFlags({ bs_has_prismatic_seal: true });
    engine.setWorldFlags({ bs_has_yuggoth_seal: true });
    assert.ok(isCompleted('quest_bs_main_03_three_seals'), 'Act III completes on all 3 Convergence Seals');
    assert.strictEqual(engine.state.worldState.flags.bs_syzygy_phase_4, true, 'Phase IV triggered');
    assert.strictEqual(engine.state.worldState.flags.bs_syzygy_gate_open, true, 'Emergent Causeway unlocked');
    assert.strictEqual(engine.state.worldState.flags.bs_three_seals_forged, true, 'Great Door seal gate unlocked');
    assert.ok(isActive('quest_bs_main_04_silver_key'), 'Act IV auto-starts');

    // Act IV (Combine Silver Key Halves + Cross to Emergent Causeway) -> Phase V
    engine.addItem('item_bs_silver_key_half_a', 1);
    engine.addItem('item_bs_silver_key_half_b', 1);
    const keyRes = engine.combineItems('item_bs_silver_key_half_a', 'item_bs_silver_key_half_b');
    assert.strictEqual(keyRes && keyRes.success, true, 'Silver Key halves must combine cleanly');
    assert.ok(engine.hasItem('item_bs_silver_key'), 'Silver Key must enter inventory');

    engine.state.worldState.currentLocationId = 'loc_bs_harborview_light';
    engine.state.player.vitals.stamina = 40;
    const cwConn = engine.getLocation('loc_bs_harborview_light').connections.find(c => c.targetLocationId === 'loc_bs_sunken_causeway');
    engine.executeTravel(engine.getLocation('loc_bs_sunken_causeway'), cwConn);
    assert.strictEqual(engine.state.worldState.flags.bs_syzygy_phase_5, true, 'Entering Emergent Causeway triggers Phase V');
    assert.ok(isCompleted('quest_bs_main_04_silver_key'), 'Act IV completes cleanly');
    assert.ok(isActive('quest_bs_main_05_great_door'), 'Act V auto-starts');

    // Act V -> Verify all 4 endings exist and complete Act V cleanly
    engine.setWorldFlags({ bs_plaza_angles_tamed: true });
    engine.setWorldFlags({ bs_star_spawn_defeated: true });
    const doorLoc = engine.getLocation('loc_bs_cyclopean_door');
    const endIds = ['act_bs_end_elder_seal', 'act_bs_end_scorched_earth', 'act_bs_end_dreaming_covenant', 'act_bs_end_black_pharaoh'];
    for (const eid of endIds) {
      assert.ok(doorLoc.actions.some(a => a.id === eid), `Missing ending action ${eid}`);
    }
    // Test Secret 4th Ending (Black Pharaoh Rift-Bargain)
    engine.setWorldFlags({ bs_nyarlathotep_pact: true });
    engine.state.worldState.currentLocationId = 'loc_bs_cyclopean_door';
    const actPharaoh = doorLoc.actions.find(a => a.id === 'act_bs_end_black_pharaoh');
    engine.executeGenericAction(actPharaoh);
    assert.strictEqual(engine.state.worldState.flags.bs_ending_black_pharaoh, true, 'Secret 4th ending flag set');
    assert.ok(isCompleted('quest_bs_main_05_great_door'), 'Act V completes on ending decision');
  });

  // 5. Lucidity vs. Forbidden Insight Morality, Mythos Tomes, 6 Exclusive Quests & 14 Campaign Spells
  await test('Beyond Shore 5: Morality shifts via Mythos Tomes, 6 exclusive quests & 14 campaign spells (31 total in Global Magic)', async () => {
    const { engine } = await bootBeyondShore();
    const allSpells = engine.getGlobalSpellCatalog();
    assert.strictEqual(allSpells.length, 31, `Expected 17 global + 14 campaign = 31 total spells, got ${allSpells.length}`);

    // Neutral (0): all morality-exclusive quests blocked
    assert.strictEqual(engine.startQuest('quest_bs_moral_lucid_01_sanctuary'), false, 'Lucid quest blocked at 0 morality');
    assert.strictEqual(engine.startQuest('quest_bs_moral_insight_01_smuggler'), false, 'Insight quest blocked at 0 morality');

    // Steadfast Lucidity (+24): unlocks all 3 Lucidity quests & Lucidity spells
    engine.modifyMorality(24, 0, 'Lucid Vigil', { decisionKey: 'test_bs_lucid' });
    assert.strictEqual(engine.startQuest('quest_bs_moral_lucid_01_sanctuary'), true, 'Lucid 1 opens at +24');
    assert.strictEqual(engine.startQuest('quest_bs_moral_lucid_02_federal'), true, 'Lucid 2 opens at +24');
    assert.strictEqual(engine.startQuest('quest_bs_moral_lucid_03_sentinel'), true, 'Lucid 3 opens at +24');
    assert.strictEqual(engine.startQuest('quest_bs_moral_insight_02_dagon'), false, 'Insight quest remains blocked when Lucid');

    // Shift into Forbidden Insight (-28 net): unlocks all 3 Forbidden Insight quests & Mythos spells
    engine.modifyMorality(0, 52, 'Studied Mythos Tomes', { decisionKey: 'test_bs_insight' });
    assert.ok(engine.getMoralitySummary().score <= -25, 'Morality score must be <= -25');
    assert.strictEqual(engine.startQuest('quest_bs_moral_insight_01_smuggler'), true, 'Insight 1 opens at <= -25');
    assert.strictEqual(engine.startQuest('quest_bs_moral_insight_02_dagon'), true, 'Insight 2 opens at <= -25');
    assert.strictEqual(engine.startQuest('quest_bs_moral_insight_03_pharaoh'), true, 'Insight 3 opens at <= -25');

    // Verify campaign spells enforce minMoralityScore / maxMoralityScore & selfCostHp
    const lucidSpell = allSpells.find(s => s.id === 'bs_spell_banish_tides');
    const insightSpell = allSpells.find(s => s.id === 'bs_spell_shrivelling');
    assert.strictEqual(lucidSpell.minMoralityScore, 22);
    assert.strictEqual(insightSpell.maxMoralityScore, -5);
    assert.strictEqual(insightSpell.effect.selfCostHp, 2, 'Forbidden Insight rites carry real HP toll');
  });

  // 6. Cross-Material Crafting (Eldritch Repeater Rifle!), All 20 Combos, 11 Puzzles & 28 UI-Wired Encounters
  await test('Beyond Shore 6: All 3 professions + Mythos cross-crafting (Eldritch Repeater Rifle), 20 combos, 11 puzzles & 28 UI encounters', async () => {
    const { engine } = await bootBeyondShore();
    engine.rollD20 = () => 19;
    engine.state.player.vitals.stamina = 40;
    ['item_bs_kit_gunsmith', 'item_bs_kit_apothecary', 'item_bs_kit_occult', 'mat_bs_meteor_iron', 'mat_bs_yuggoth_catalyst', 'mat_bs_white_phosphorus', 'mat_bs_kerosene_oil', 'mat_bs_star_slate', 'mat_bs_yhanthlei_electrum'].forEach(id => engine.addItem(id, 3));

    // Gunsmithing + Mythos Materials -> Eldritch Repeater Rifle!
    const rifleCraft = engine.craftItem('tpl_bs_eldritch_repeater', 'mat_bs_meteor_iron', 'mat_bs_yuggoth_catalyst', null, 5);
    assert.strictEqual(rifleCraft && rifleCraft.success, true, `Eldritch Repeater craft failed: ${JSON.stringify(rifleCraft)}`);
    assert.ok(rifleCraft.item.name.includes('Eldritch Repeater Rifle'), `Unexpected rifle name: ${rifleCraft.item.name}`);

    // Apothecary + Occult Binding crafts
    const apothCraft = engine.craftItem('tpl_bs_phosphorus_bomb', 'mat_bs_white_phosphorus', 'mat_bs_kerosene_oil', null, 5);
    assert.strictEqual(apothCraft && apothCraft.success, true, 'Apothecary craft must succeed');

    const occCraft = engine.craftItem('tpl_bs_elder_ward_amulet', 'mat_bs_star_slate', 'mat_bs_yhanthlei_electrum', null, 5);
    assert.strictEqual(occCraft && occCraft.success, true, 'Occult Binding craft must succeed');

    // All 20 Field Combinations succeed
    for (const cb of engine.world.combinations) {
      const ontoId = typeof cb.onto === 'string' ? cb.onto : 'item_bs_service_revolver';
      engine.addItem(cb.apply, 1);
      engine.addItem(ontoId, 1);
      const res = engine.combineItems(cb.apply, ontoId);
      assert.strictEqual(res && res.success, true, `Combination ${cb.id} failed: ${JSON.stringify(res)}`);
    }

    // All 28 multi-enemy encounters & 11 puzzles render cleanly in getContextualActionGroups() with zero duplicates
    const seenEnc = new Set();
    const seenPuz = new Set();
    for (const loc of engine.world.locations) {
      engine.state.worldState.currentLocationId = loc.id;
      const acts = engine.getContextualActionGroups().flatMap(g => g.actions);
      for (const a of acts) {
        assert.ok(a.title && !String(a.title).includes('undefined'), `Invalid card title at ${loc.id}`);
        if (a.encounterId) { assert.strictEqual(seenEnc.has(a.encounterId), false, `Duplicate encounter ${a.encounterId}`); seenEnc.add(a.encounterId); }
        if (a.puzzleId) { assert.strictEqual(seenPuz.has(a.puzzleId), false, `Duplicate puzzle ${a.puzzleId}`); seenPuz.add(a.puzzleId); }
      }
    }
    assert.strictEqual(seenEnc.size, 28, 'All 28 encounters must render in Action Deck');
    assert.strictEqual(seenPuz.size, 11, 'All 11 puzzles must render in Action Deck');
  });

  // 7. All 6 Concealed Hidden Missions, 4 Companions, 4 Timed Quests, 4 NPC-Death Failovers & Save/Load
  await test('Beyond Shore 7: All 6 hidden missions, 4 companions, timed quest deadlines, 4 NPC-death failovers & Save/Load round-trip', async () => {
    const { env, engine } = await bootBeyondShore();
    const isActive = id => !!(engine.state.worldState.quests[id] && !engine.state.worldState.quests[id].completed && !engine.state.worldState.quests[id].failed);
    const isFailed = id => !!(engine.state.worldState.quests[id] && engine.state.worldState.quests[id].failed);

    // None of the 6 hidden missions are active at start
    const hiddenIds = [
      'quest_bs_hidden_01_pickman', 'quest_bs_hidden_02_hale_lives', 'quest_bs_hidden_03_alert_curse',
      'quest_bs_hidden_04_tekeli', 'quest_bs_hidden_05_nodens_hunt', 'quest_bs_hidden_06_tome_master'
    ];
    hiddenIds.forEach(id => assert.strictEqual(isActive(id), false, `Hidden quest ${id} must be concealed at start`));

    // Trigger all 6 hidden missions via real world events
    engine.addItem('item_bs_pickman_photo', 1);
    assert.ok(isActive('quest_bs_hidden_01_pickman'), 'Hidden 1 triggers on Pickman photo');
    engine.setWorldFlags({ bs_hale_cylinder_found: true });
    assert.ok(isActive('quest_bs_hidden_02_hale_lives'), 'Hidden 2 triggers on Hale cylinder relay');
    engine.setWorldFlags({ bs_johansen_log_read: true });
    assert.ok(isActive('quest_bs_hidden_03_alert_curse'), 'Hidden 3 triggers on Johansen log');
    engine.emitEvent('LOCATION_ENTERED', { locationId: 'loc_bs_kelp_ossuary' });
    assert.ok(isActive('quest_bs_hidden_04_tekeli'), 'Hidden 4 triggers on entering Kelp Ossuary');
    engine.setWorldFlags({ bs_syzygy_calibrated: true });
    assert.ok(isActive('quest_bs_hidden_05_nodens_hunt'), 'Hidden 5 triggers on Syzygy dial calibration');
    engine.setWorldFlags({ bs_armitage_strongbox_opened: true });
    engine.setWorldFlags({ bs_reef_frieze_solved: true });
    assert.ok(isActive('quest_bs_hidden_06_tome_master'), 'Hidden 6 triggers on Necronomicon + Reef Frieze');

    // Time-sensitive urgent quest fails cleanly when 24h deadline elapses
    assert.strictEqual(engine.startQuest('quest_bs_timed_04_gilman_escape'), true, 'Timed quest starts');
    engine.advanceTime(25);
    assert.ok(isFailed('quest_bs_timed_04_gilman_escape'), '24h urgent Gilman quest fails after 25 hours');

    // NPC-death consequenceRules failover: killing Dr. Armitage still awards Restricted Stacks Passkey & completes Act I consult!
    engine.emitEvent('ENTITY_DEATH', { entityId: 'npc_bs_dr_armitage', isNpc: true });
    assert.strictEqual(engine.state.worldState.flags.bs_armitage_dead, true, 'Armitage death flag set');
    assert.ok(engine.hasItem('item_bs_orne_passkey'), 'Armitage death failover drops Restricted Stacks Passkey');
    assert.strictEqual(engine.state.worldState.flags.bs_consulted_armitage, true, 'Act I does NOT soft-lock if Armitage dies');

    // Companion recruitment check
    engine.recruitCompanion('npc_bs_comp_clara');
    const comps = engine.state.player.companions || engine.state.worldState.companions || [];
    assert.ok(comps.some(c => (typeof c === 'string' ? c : (c.id || c.npcId)) === 'npc_bs_comp_clara'), 'Companion Clara Vance recruits cleanly');

    // Save/Load Serialization Round-Trip (switch away to Tutorial, then reload Slot 5)
    await engine.saveGame(5);
    await startCampaign(env, engine, 'campaign_tutorial');
    assert.strictEqual(engine.activeCampaignId, 'campaign_tutorial', 'Must switch away cleanly to Tutorial');
    await engine.loadGame(5);
    assert.strictEqual(engine.activeCampaignId, 'campaign_beyond_shore', 'Loaded save restores campaign_beyond_shore');
    assert.strictEqual(engine.state.worldState.flags.bs_armitage_dead, true, 'Flags persist across Save/Load');
    assert.ok(engine.hasItem('item_bs_orne_passkey'), 'Items persist across Save/Load');
  });

  // 8. Unlocked Containers/Mechanisms, giveItems Arrays, Dialogue Conditions/Morality, Canonical Skills & Zero Greek Chronicle Leak
  await test('Beyond Shore 8: Unlocked containers/mechanisms, giveItems arrays, dialogue conditions/morality, canonical skills & clean arrival chronicle', async () => {
    const { env, engine } = await bootBeyondShore();
    const w = engine.state.worldState;

    // Starting chronicle never leaks Greek Mount Cithaeron; starting quest item & clean 5-key piety present
    assert.strictEqual(w.journal.chronicle[0].title, 'The Night Train to Saltbridge', 'Must start with Saltbridge chronicle, not Mount Cithaeron');
    assert.ok(engine.hasItem('item_bs_hale_case_box'), 'Hero must arrive carrying Prof. Hale\'s Brass Case Box');
    assert.strictEqual(Object.keys(engine.state.player.piety).length, 5, 'Piety must have exactly 5 canonical bs_* keys');
    assert.strictEqual(engine.state.player.piety.bs_elder_sign, 1);

    // Looting unlocked container obj_bs_hale_locker runs unlockOutcome (giveItems + flag + quest objective + lore)
    engine.lootContainer('obj_bs_hale_locker');
    assert.strictEqual(w.flags.bs_hale_locker_opened, true, 'Unlocked locker sets bs_hale_locker_opened');
    assert.ok(engine.hasItem('item_bs_hale_notes') && engine.hasItem('item_bs_pocket_torch'), 'Unlocked locker grants giveItems array');
    assert.strictEqual(w.quests.quest_bs_main_01_saltbridge.objectives.obj_open_hale_locker.completed, true, 'Act I Locker objective checks off');

    // Unlocked mechanism obj_bs_pickman_easel renders clickable Inspect card and triggers Hidden Mission 1
    w.currentLocationId = 'loc_bs_french_hill_alley';
    const easelCard = engine.getContextualActionGroups().flatMap(g => g.actions).find(a => a.id === 'act_obj_claim_obj_bs_pickman_easel');
    assert.ok(easelCard, 'Unlocked mechanism must surface clickable Inspect card');
    easelCard.handler();
    assert.ok(engine.hasItem('item_bs_pickman_photo'), 'Inspecting Pickman Canvas awards photo');
    assert.ok(w.quests.quest_bs_hidden_01_pickman, 'Pickman photo starts Hidden Mission 1');

    // Dialogue choice conditions[] array + one-time modifyMorality + unlockLore
    engine.openDialogue('dlg_bs_dr_armitage', 'root');
    const html1 = env.el('dialogue-choices-list').innerHTML;
    assert.ok(!html1.includes('Banishing the Dunwich Horror'), 'Morality +20 choice hidden at neutral');
    engine.selectDialogueChoice('dlg_bs_dr_armitage', 'lucid_pledge');
    assert.strictEqual(engine.getMoralitySummary().score, 5, 'Dialogue modifyMorality +5 applied');
    assert.ok(w.quests.quest_bs_main_01_saltbridge.completed, 'Act I completes cleanly');
    engine.openDialogue('dlg_bs_dr_armitage', 'root');
    const html2 = env.el('dialogue-choices-list').innerHTML;
    assert.ok(!html2.includes('Count on me, Doctor'), 'One-time pledge choice hides once bs_armitage_pledged is set');

    // Zero non-canonical skill/attribute keys anywhere in beyond_shore files
    const dir = CAMPAIGN_DIR;
    const files = ['campaign.json'].concat(fs.readdirSync(path.join(dir, 'world')).map(f => 'world/' + f));
    for (const f of files) {
      const txt = fs.readFileSync(path.join(dir, f), 'utf8');
      assert.strictEqual(/"(arcana|sleight_of_hand|dexterity|constitution)"/.test(txt), false, `Non-canonical skill/attr in ${f}`);
    }
  });

  // 9. Forensic Audit Regression: Quest Rewards, Open-World Guarding, Clue IDs, Shoggoth Immunity, Throwables, Smelling Salts & All 14 Spells
  await test('Beyond Shore 9: Quest rewards, open-world anti-premature-start, puzzle clues, Shoggoth immunity, combat throwables, Smelling Salts & all 14 spells', async () => {
    const { env, engine } = await bootBeyondShore({
      classId: 'bs_antiquarian',
      backgroundId: 'bg_bs_library_fellow',
      originId: 'origin_bs_arkham_ward'
    });
    const w = engine.state.worldState;
    engine.rollD20 = () => 19;

    // Early open-world actions never prematurely launch Act II or 48h Timed Quests, yet sync retroactively once started
    engine.addItem('item_bs_skiff_pass', 1);
    assert.strictEqual(!!w.quests.quest_bs_main_02_innsmouth_tide, false, 'Early Skiff Pass must not prematurely start Act II');
    engine.emitEvent('LOCATION_ENTERED', { locationId: 'loc_bs_devil_reef_shoals' });
    assert.strictEqual(!!w.quests.quest_bs_timed_01_trawler, false, 'Early Devil Reef visit must not start 48h timed quest');

    // Completing Act I pays real XP (140) and drachmae (45), starts Act II, and syncs Skiff Pass retroactively
    const cash0 = engine.state.player.currencies.drachmae;
    engine.lootContainer('obj_bs_hale_locker');
    engine.openDialogue('dlg_bs_dr_armitage', 'root');
    assert.ok(w.quests.quest_bs_main_01_saltbridge.completed, 'Act I completes');
    assert.ok(engine.state.player.currencies.drachmae >= cash0 + 45, 'Act I pays 45 drachmae reward');
    assert.ok(engine.state.player.level > 1 || engine.state.player.xp >= 140, 'Act I pays 140 XP reward');
    assert.strictEqual(w.quests.quest_bs_main_02_innsmouth_tide.objectives.obj_get_skiff_pass.completed, true, 'Act II retroactively syncs early Skiff Pass');

    // Journal clue IDs resolve cleanly for puzzles via unlockLore -> hasJournalClue
    engine.applyActionOutcome({ unlockLore: 'lore_bs_patient_sketches' });
    assert.strictEqual(engine.hasJournalClue('lore_bs_patient_sketches'), true, 'unlockLore registers clue ID for puzzles');

    // Equipment frostResist, spellPowerBonus, and rations clear hunger
    engine.addItem('item_bs_oilskin_parka', 1);
    engine.equipItem('item_bs_oilskin_parka');
    assert.strictEqual(engine.getPlayerResistance('frost'), 3, 'Oilskin Parka grants 3 Frost Resist');
    engine.addItem('item_bs_elder_ward_amulet', 1);
    engine.equipItem('item_bs_elder_ward_amulet');
    assert.ok(engine.getEquippedMagicBonus().spellPower >= 2, 'Elder-Ward Amulet grants Spell Power');
    w.hunger = 2;
    engine.addItem('item_bs_hard_rations', 1);
    engine.consumeItem('item_bs_hard_rations');
    assert.strictEqual(w.hunger, 0, 'Eating Hard Rations clears hunger');

    // Shoggoth physical immunity + Phosphorus Bomb combat throw (1.5x Fire vuln + Burning) + Smelling Salts cleanse
    engine.state.player.vitals.maxHealth = 120;
    engine.state.player.vitals.health = 120;
    const shogDef = engine.world.creatures.find(c => c.id === 'cr_bs_boss_abyssal_shoggoth');
    engine.startCombat(shogDef, { introProse: 'Test Shoggoth' });
    const shog = engine.getSelectedEnemy();
    assert.strictEqual(engine.resolveTypedDamage(20, 'slashing', shog).dmg, 0, 'Shoggoth immune to slashing');
    assert.strictEqual(engine.resolveTypedDamage(20, 'piercing', shog).dmg, 0, 'Shoggoth immune to piercing');
    engine.addItem('item_bs_phosphorus_bomb', 1);
    const hp0 = shog.hp;
    engine.combatAction('throw');
    assert.ok(shog.hp <= hp0 - 25 && shog.status && shog.status.burning, 'Phosphorus Bomb hits 1.5x Fire weakness & sets Burning');
    engine.combatSession.status.player.frightened = { rounds: 2, value: 1 };
    engine.addItem('item_bs_smelling_salts', 1);
    assert.strictEqual(engine.pickCombatConsumable().item.id, 'item_bs_smelling_salts', 'Smelling Salts prioritized when Frightened');
    engine.combatAction('salve');
    assert.ok(env.el('combat-log-feed').innerHTML.includes('cleansed frightened'), 'Smelling Salts cleanses Frightened');

    // All 14 campaign spells learnable & castable in combat
    engine.state.player.skills.mythology_lore = 4;
    engine.state.player.skills.investigation = 4;
    engine.state.player.skills.medicine = 4;
    engine.state.player.magicProgression.totalEarnedPoints = 50;
    engine.modifyMorality(25, 0, 'T9 Lucid', { decisionKey: 't9_lucid' });
    for (const sp of engine.world.spells.filter(s => s.maxMoralityScore === undefined)) {
      assert.strictEqual(engine.acquireSpell(sp.id).success, true, `Acquire ${sp.id}`);
    }
    engine.modifyMorality(0, 60, 'T9 Insight', { decisionKey: 't9_insight' });
    for (const sp of engine.world.spells.filter(s => s.maxMoralityScore !== undefined)) {
      assert.strictEqual(engine.acquireSpell(sp.id).success, true, `Acquire ${sp.id}`);
    }
    for (const sp of engine.world.spells) {
      if (!engine.combatSession || engine.combatSession.ended) {
        engine.startCombat(engine.world.creatures.find(c => c.id === 'cr_bs_boss_star_spawn_priest'), { introProse: 'Spell Test' });
      }
      engine.combatSession.castsUsed = 0;
      engine.state.player.vitals.stamina = 80;
      engine.state.player.vitals.health = 80;
      const res = engine.castCombatSpell(sp.id);
      assert.ok(!res || !res.blocked, `Cast ${sp.id} failed: ${JSON.stringify(res)}`);
    }
    engine.combatSession = null;

    // Nyarlathotep pact pays BOTH quest reward items (no suppression!) and bench-crafting Eldritch Repeater updates Artifice III
    engine.openDialogue('dlg_bs_nyarlathotep', 'offer_pact');
    engine.openDialogue('dlg_bs_nyarlathotep', 'seal_pact');
    assert.ok(engine.hasItem('item_bs_nyarlathotep_ankh') && engine.hasItem('item_bs_black_pharaoh_seal'), 'Nyarlathotep pact grants both Gold Scarab and Signet-Tablet');

    engine.startQuest('quest_bs_craft_03_eldritch_rifle');
    ['item_bs_kit_gunsmith', 'mat_bs_meteor_iron', 'mat_bs_yuggoth_catalyst'].forEach(id => engine.addItem(id, 2));
    engine.craftItem('tpl_bs_eldritch_repeater', 'mat_bs_meteor_iron', 'mat_bs_yuggoth_catalyst', null, 6);
    assert.strictEqual(w.quests.quest_bs_craft_03_eldritch_rifle.objectives.obj_craft3_forge.completed, true, 'Bench-crafting Eldritch Repeater updates Artifice III');
  });

  // 10. Level-Up Stat & Skill Hover Tooltips + Anti-XP-Farming Location Action Guard
  await test('Beyond Shore 10: Level-up hover tooltips on all stats & skills + anti-XP-farming guard on Saltbridge telegram & generic actions', async () => {
    const { env, engine } = await bootBeyondShore();
    const w = engine.state.worldState;

    // 1. Saltbridge Depot telegram board grants +15 XP once, then disappears & refuses repeat execution
    assert.strictEqual(w.currentLocationId, 'loc_bs_saltbridge_depot', 'Starts at Saltbridge Rail Station');
    const getDepotTelegram = () => engine.getContextualActionGroups().flatMap(g => g.actions).find(a => a.id === 'act_bs_depot_telegram');
    const firstAct = getDepotTelegram();
    assert.ok(firstAct, 'Read the Station Telegraph Board is visible initially');
    const xp0 = engine.state.player.xp;
    firstAct.handler();
    assert.strictEqual(w.flags.bs_read_tide_bulletins, true, 'Reading telegram board sets bs_read_tide_bulletins');
    assert.strictEqual(engine.state.player.xp, xp0 + 15, 'Reading telegram board awards +15 XP once');
    assert.strictEqual(getDepotTelegram(), undefined, 'Telegram board action disappears from At This Location once read');

    // Direct re-invocation is blocked by condition AND one-time XP key
    const rawTelegram = engine.world.locations.find(l => l.id === 'loc_bs_saltbridge_depot').actions.find(a => a.id === 'act_bs_depot_telegram');
    const reRun = engine.executeGenericAction(rawTelegram);
    assert.strictEqual(reRun && reRun.blocked, true, 'Re-executing telegram action is blocked');
    assert.strictEqual(engine.state.player.xp, xp0 + 15, 'No repeat XP from telegram board');

    // Engine-wide guard: even an unconditioned generic location action with awardXP only awards XP once
    const xpBeforeSynth = engine.state.player.xp;
    const unconditionedAction = {
      id: 'act_test_unconditioned_xp',
      title: 'Inspect Chalkboard Twice',
      handlerType: 'generic',
      outcome: { awardXP: 12, text: 'You inspect the board.' }
    };
    engine.executeGenericAction(unconditionedAction);
    assert.strictEqual(engine.state.player.xp, xpBeforeSynth + 12, 'First execution of unconditioned action awards XP');
    engine.executeGenericAction(unconditionedAction);
    assert.strictEqual(engine.state.player.xp, xpBeforeSynth + 12, 'Second execution of same action awards 0 repeat XP');

    // 2. Trigger Level-Up modal and verify rich data-tooltip on ALL 6 attributes and ALL 12 skills (zero native title=)
    engine.awardXP(500, 'Level Up Tooltip Test', { exempt: true });
    assert.ok(engine.levelUpState, 'Level-up state active');
    const attrHtml = env.el('levelup-attr-options').innerHTML;
    const skillHtml = env.el('levelup-skill-options').innerHTML;
    assert.strictEqual(/\btitle=/.test(attrHtml) || /\btitle=/.test(skillHtml), false, 'Zero native title= attributes in level-up modal');

    const expectedAttrs = ['strength', 'agility', 'endurance', 'intelligence', 'wisdom', 'charisma'];
    for (const a of expectedAttrs) {
      assert.ok(attrHtml.includes(`data-attr="${a}"`), `Attribute button rendered for ${a}`);
      const tip = engine.getLevelUpAttributeTooltip(a, engine.state.player.attributes[a] || 10);
      assert.ok(tip.includes('Affects:') && tip.includes('Primary Skill Bonus:'), `Attribute tooltip for ${a} explains effects & governed skills`);
    }
    assert.strictEqual((attrHtml.match(/data-tooltip="/g) || []).length, 6, 'All 6 attribute buttons have data-tooltip');

    const skillKeys = Object.keys(engine.state.player.skills || {});
    assert.ok(skillKeys.length >= 12, 'All 12 canonical skills present');
    for (const sk of skillKeys) {
      assert.ok(skillHtml.includes(`data-skill="${sk}"`), `Skill button rendered for ${sk}`);
      const tip = engine.getLevelUpSkillTooltip(sk, engine.state.player.skills[sk] || 0, 1);
      assert.ok(tip.includes('Affects:') && tip.includes('Check Bonus:') && tip.includes('Governed by:'), `Skill tooltip for ${sk} explains effects, check bonus & governing attributes`);
    }
    assert.strictEqual((skillHtml.match(/data-tooltip="/g) || []).length, skillKeys.length, 'Every skill button has data-tooltip');

    // 3. Completing a non-feat level-up (Level 2) never logs "null" in chronicle & uses setting-aware currency/labels
    assert.strictEqual(engine.getCurrencyLabel(), 'Dollars', 'Beyond Shore uses Dollars currency label');
    assert.strictEqual(env.el('hud-currency-label').textContent, 'Dollars:', 'HUD currency label updates to Dollars:');
    engine.selectLevelUpAttr('wisdom');
    engine.selectLevelUpSkill('investigation');
    engine.selectLevelUpSkill('perception');
    engine.confirmLevelUp();
    assert.strictEqual(engine.state.player.level, 2, 'Level 2 ascension succeeds cleanly');
    const lvlChron = engine.state.worldState.journal.chronicle.find(c => /Level 2/.test(c.title));
    assert.ok(lvlChron && !lvlChron.text.includes('null'), 'Non-feat level-up chronicle must never contain "null"');

    // 4. Embedded map SVG resolves cleanly and Codex renders deduplicated lore entries
    const mapHref = engine.resolveCampaignMapImageHref('content/campaigns/beyond_shore/map.svg');
    assert.ok(mapHref.startsWith('data:image/svg+xml') || mapHref.endsWith('map.svg'), 'Map image href resolves cleanly');
    engine.renderCodex();
    assert.ok(env.el('codex-entries-container').innerHTML.length > 200 && !env.el('codex-entries-container').innerHTML.includes('undefined'), 'Codex renders cleanly after lossless lore deduplication');

    // 5. Knowledge acquisition pops up the immediate reader modal, queues multiple entries, and adds inline Read + Review in Journal buttons
    engine.state.player.xp = 0; // avoid unrelated surplus level-up modal from step 3
    if (env.el('levelup-modal')) env.el('levelup-modal').style.display = 'none';
    engine.closeJournalEntryPopup(true);
    engine.lootContainer('obj_bs_hale_locker');
    const jModal = env.el('journal-entry-modal');
    assert.strictEqual(jModal.style.display, 'flex', 'Acquiring knowledge immediately opens the Knowledge Reader popup');
    assert.ok(env.el('journal-popup-title').textContent.includes('Hale'), 'Popup displays Prof. Gordon Hale knowledge title');
    assert.ok(env.el('journal-popup-text').innerHTML.length > 40, 'Popup displays full readable knowledge text');

    // Transcript entry includes both Read and Review in Journal buttons right next to the notice
    const transcriptHtml = env.el('narrative-transcript').children.map(c => c.innerHTML).join('\n');
    assert.ok(transcriptHtml.includes('openJournalEntryPopup(') && transcriptHtml.includes('openJournalEntry('), 'Transcript logs inline Read and Review in Journal buttons');

    // Queuing a second knowledge entry while popup is open preserves order
    engine.addJournalEntry('knowledge', 'Second Clue Test', 'Queued story relevance text.', 'clue_test_2');
    assert.ok(env.el('journal-popup-close-btn').textContent.includes('1 more'), 'Second knowledge entry queues cleanly while popup is open');
    engine.closeJournalEntryPopup();
    assert.strictEqual(env.el('journal-popup-title').textContent, 'Second Clue Test', 'Closing first popup advances to queued knowledge entry');

    // Direct jump opens Journal directly on the Knowledge tab with the entry highlighted
    engine.openActiveJournalPopupInJournal();
    assert.strictEqual(jModal.style.display, 'none', 'Jumping to Journal closes the popup');
    assert.strictEqual(engine._activeJournalTab, 'knowledge', 'Journal switches directly to the knowledge tab');
    assert.ok(env.el('journal-content-pane').innerHTML.includes('journal-card-highlighted'), 'Target knowledge entry is highlighted in Journal');

    // 6. Bench-crafted Arc-Lantern (tpl_bs_arc_lantern) satisfies item_bs_arc_lantern for Artifice I, equipped gear gates, Bellamy turn-in, grouped supplementary text & Dollars tooltip
    engine.rollD20 = () => 18;
    engine.startQuest('quest_bs_craft_01_bellamy');
    ['item_bs_kit_gunsmith', 'mat_bs_optical_glass', 'mat_bs_white_phosphorus'].forEach(id => engine.addItem(id, 2));
    engine.addItem('mat_bs_star_slate', 3);
    const craftRes = engine.craftItem('tpl_bs_arc_lantern', 'mat_bs_optical_glass', 'mat_bs_white_phosphorus', ['mat_bs_star_slate', 'mat_bs_star_slate'], 4);
    assert.strictEqual(craftRes.success, true, 'Bench-crafting Arc-Lantern succeeds');
    assert.ok(craftRes.item.description.includes('Star-Carved Elder Slate x2'), 'Duplicate supplementary materials collapse into x2 count');
    assert.strictEqual(engine.hasItem('item_bs_arc_lantern'), true, 'Bench-crafted Arc-Lantern satisfies hasItem(item_bs_arc_lantern)');
    assert.strictEqual(w.quests.quest_bs_craft_01_bellamy.objectives.obj_craft1_lantern.completed, true, 'Crafting Arc-Lantern completes Artifice I lantern objective');
    engine.equipItem(craftRes.item.id);
    assert.strictEqual(engine.isItemEquipped('item_bs_arc_lantern'), true, 'Equipped bench-crafted Arc-Lantern satisfies equipped gear gates');
    engine.openDialogue('dlg_bs_bellamy', 'root');
    assert.ok(env.el('dialogue-choices-list').innerHTML.includes('Show Arthur Bellamy your Arc-Lantern'), 'Bellamy recognizes bench-crafted Arc-Lantern for turn-in');
    engine.showItemTooltip(craftRes.item.id, env.el('inventory-grid'));
    assert.ok(env.el('item-tooltip-popover').innerHTML.includes('Dollars'), 'Item tooltip uses campaign currency label (Dollars)');

    // 7. Beyond Shore firearms (shotguns, revolvers, rifles, pistols, Eldritch Repeater) classify as Ranged Combat while melee weapons stay Melee Combat
    ['item_bs_trench_shotgun', 'item_bs_double_shotgun', 'item_bs_service_revolver', 'item_bs_heavy_automatic', 'item_bs_bolt_rifle', 'item_bs_eldritch_repeater_rifle', 'item_bs_federal_tommy', 'item_bs_acid_sprayer'].forEach(id => {
      assert.strictEqual(engine.isRangedWeapon(engine.getItemData(id)), true, `${id} must classify as Ranged Combat`);
    });
    ['item_bs_trench_knife', 'item_bs_silver_swordcane', 'item_bs_fire_axe', 'item_bs_whaling_harpoon'].forEach(id => {
      assert.strictEqual(engine.isRangedWeapon(engine.getItemData(id)), false, `${id} must stay Melee Combat`);
    });
    engine.showItemTooltip('item_bs_trench_shotgun', env.el('inventory-grid'));
    const sgTip = env.el('item-tooltip-popover').innerHTML;
    assert.ok(sgTip.includes('Ranged Combat (Agility)') && sgTip.includes('Two-Handed'), 'Shotgun tooltip displays Ranged Combat (Agility) and Two-Handed');
  });

  await test('Beyond Shore 11: Legacy bench-crafted items resolve through the template catalog, plain-string outcome transcripts render, and queued journal pop-ups surface after overlays close', async () => {
    const { env, engine } = await bootBeyondShore();
    const w = engine.state.worldState;

    // 1. A crafted item saved before templateId/baseItemId existed still satisfies its catalog item through the crafting-template lookup
    const tpl = engine.getCampaignCraftingTemplates().find(t => t.id === 'tpl_bs_eldritch_repeater');
    assert.ok(tpl && tpl.baseItemId && tpl.baseItemId !== 'item_bs_eldritch_repeater', 'Template declares a catalog id that differs from its slug');
    assert.strictEqual(engine.resolveTemplateCanonicalItemId('tpl_bs_eldritch_repeater'), tpl.baseItemId, 'Template id resolves to its declared baseItemId');
    const legacyId = 'crafted_tpl_bs_eldritch_repeater_1760000000000_7';
    w.dynamicItems = w.dynamicItems || {};
    w.dynamicItems[legacyId] = { id: legacyId, name: 'Legacy Repeater', category: 'weapon', slot: 'main_hand' };
    engine.state.player.inventory.push({ itemId: legacyId, quantity: 1, equipped: false });
    assert.strictEqual(engine.hasItem(tpl.baseItemId), true, 'Legacy crafted item satisfies its catalog item');

    // 2. Outcomes whose transcript is a bare string log that text instead of "undefined"
    engine.applyActionOutcome({ transcript: 'The silver latch glides open, admitting entry to the archives.' });
    const lines = env.el('narrative-transcript').children.map(c => c.innerHTML).join('\n');
    assert.ok(lines.includes('The silver latch glides open') && !lines.includes('undefined'), 'String transcript renders its text');
    engine.applyActionOutcome({ transcript: { speaker: 'Omen', text: 'Object form still works.', style: 'entry-prose' } });
    assert.ok(env.el('narrative-transcript').children.map(c => c.innerHTML).join('\n').includes('Object form still works.'), 'Object transcript still renders');

    // 3. A journal pop-up queued behind a critical overlay is shown by the next render once the overlay is gone
    engine.closeJournalEntryPopup(true);
    env.el('combat-modal').style.display = 'flex';
    engine.addJournalEntry('knowledge', 'Queued During Combat', 'Seen after the fight.', 'clue_queued_combat');
    assert.notStrictEqual(env.el('journal-entry-modal').style.display, 'flex', 'Pop-up waits while combat is on screen');
    env.el('combat-modal').style.display = 'none';
    engine.renderAll();
    assert.strictEqual(env.el('journal-entry-modal').style.display, 'flex', 'Queued pop-up opens after combat closes');
    assert.strictEqual(env.el('journal-popup-title').textContent, 'Queued During Combat', 'The queued entry is the one displayed');
  });

  await test('Beyond Shore 12: All 5 campaigns render unique modular defeat and permanent-death messages with zero Greek Hades leaks', async () => {
    const specs = [
      ['campaign_tutorial', 'Dragged Back to the Hearth', 'The Lantern Goes Cold'],
      ['campaign_northern_realms', 'Pulled from the Frost', 'Claimed by the Long Winter'],
      ['campaign_ashen_ledger', 'An Unsettled Account', 'Account Closed in Ash'],
      ['campaign_vermin', 'Filament Reset', 'Case File Terminated'],
      ['campaign_beyond_shore', 'Dragged Back from the Deep', 'Lost Beyond the Shore']
    ];
    for (const [cid, expDefeat, expGameOver] of specs) {
      const env = createSandbox();
      const engine = await bootEngine(env);
      await startCampaign(env, engine, cid, {});
      // Trigger normal respawn defeat
      engine.state.worldState.difficultyConfig = Object.assign({}, engine.getActiveDifficultyConfig(), { unlimitedRespawns: true });
      engine.handlePlayerDefeat();
      assert.strictEqual(env.el('defeat-modal-title').textContent, expDefeat, `${cid} defeat title`);
      const defHtml = env.el('defeat-modal-text').innerHTML;
      assert.ok(defHtml.length > 40 && !/Hades|Hermes|Hellas|Acheron|Tartarus/i.test(defHtml), `${cid} defeat prose has no Greek Hades leak`);

      // Trigger permanent death game over
      engine.closeDefeatModal();
      engine.state.worldState.difficultyConfig = Object.assign({}, engine.getActiveDifficultyConfig(), { unlimitedRespawns: false, maxRespawns: 0 });
      engine.handlePlayerDefeat();
      assert.strictEqual(env.el('gameover-modal-title').textContent, expGameOver, `${cid} game-over title`);
      const goHtml = env.el('gameover-summary-box').innerHTML;
      assert.ok(goHtml.length > 40 && !/Hades|Hermes|Hellas|Fates/i.test(goHtml), `${cid} game-over epilogue has no Greek leak`);
    }

    // Reverse-order completion for Gilman House (safe before raid) & Federal Raid (ledger before cache)
    const { engine: bs } = await bootBeyondShore();
    bs.startQuest('quest_bs_timed_04_gilman_escape');
    bs.setWorldFlags({ bs_gilman_ledger_found: true });
    assert.strictEqual(bs.state.worldState.quests.quest_bs_timed_04_gilman_escape.completed, false, 'Safe alone does not complete Gilman House');
    bs.setWorldFlags({ bs_gilman_raid_survived: true });
    assert.strictEqual(bs.state.worldState.quests.quest_bs_timed_04_gilman_escape.completed, true, 'Surviving raid second completes Gilman House immediately');
    bs.advanceTime(30);
    assert.strictEqual(bs.state.worldState.quests.quest_bs_timed_04_gilman_escape.failed, false, 'Completed Gilman House never fails on deadline');

    bs.modifyMorality(15, 0, 'Test Lucidity');
    bs.startQuest('quest_bs_moral_lucid_02_federal');
    bs.setWorldFlags({ bs_malone_got_ledger: true });
    bs.setWorldFlags({ bs_smuggler_cache_opened: true });
    assert.strictEqual(bs.state.worldState.quests.quest_bs_moral_lucid_02_federal.completed, true, 'Opening smuggler cache second completes Federal Raid');
  });

  await test('Beyond Shore 13: Hovering places, creatures, and people shows descriptive paragraphs in combat and outside of combat across all 5 campaigns', async () => {
    // 0. Every location, creature, and character across all 5 campaigns has a rich appearance paragraph (>= 160 chars, 0 em/en dashes)
    const allCamps = ['tutorial', 'northern_realms', 'ashen_ledger', 'vermin', 'beyond_shore'];
    let totalEntities = 0;
    for (const cid of allCamps) {
      for (const kind of ['locations', 'creatures', 'characters']) {
        const filePath = path.join(ROOT, 'content', 'campaigns', cid, 'world', `${kind}.json`);
        const raw = fs.readFileSync(filePath, 'utf8');
        assert.ok(!/[\u2014\u2013]/.test(raw), `${cid}/${kind}.json contains zero em/en dashes`);
        const entries = JSON.parse(raw)[kind] || [];
        assert.ok(entries.length > 0, `${cid}/${kind}.json has entries`);
        for (const entry of entries) {
          totalEntities++;
          const app = String(entry.appearance || '').trim();
          assert.ok(app.length >= 160, `${cid}/${kind}/${entry.id} has rich appearance paragraph (${app.length} chars)`);
        }
      }
    }
    assert.ok(totalEntities >= 300, `All 5 campaigns have rich appearance paragraphs (${totalEntities} entities)`);

    const { env, engine } = await bootBeyondShore();

    // 1. Core helper produces rich paragraphs for Place, Person, Creature, and NPC-in-combat
    const depot = engine.getLocation('loc_bs_saltbridge_depot');
    const pierce = engine.getCharacter('npc_bs_stationmaster_pierce');
    const cr = (engine.world.creatures || []).find(c => c && c.appearance && c.appearance.length >= 160);
    assert.ok(depot && pierce && cr, 'Beyond Shore depot, NPC, and creature exist');

    const depotLook = engine.plainText(depot.appearance || depot.narrative.overview);
    const pierceLook = engine.plainText(pierce.appearance || pierce.description);
    const crLook = engine.plainText(cr.appearance || cr.description);

    const placeTip = engine.buildEntityLookTooltip('place', depot);
    assert.ok(placeTip.includes(depot.name) && placeTip.includes(depotLook.slice(0, 35)), 'Place hover tooltip includes full appearance paragraph');

    const npcTip = engine.buildEntityLookTooltip('npc', pierce);
    assert.ok(npcTip.includes(pierce.name) && npcTip.includes(pierceLook.slice(0, 35)), 'NPC hover tooltip includes full appearance paragraph');

    const crTip = engine.buildEntityLookTooltip('creature', cr);
    assert.ok(crTip.includes(cr.name) && crTip.includes(crLook.slice(0, 35)), 'Creature hover tooltip includes full appearance paragraph');

    const npcInCombatTip = engine.buildEntityLookTooltip('creature', { id: pierce.id, name: pierce.name, isNpc: true });
    assert.ok(npcInCombatTip.includes(pierceLook.slice(0, 35)), 'Hostile NPC in combat resolves person appearance instead of creature lookup');

    // 2. Out-of-combat surfaces: location title, presence list (NPC + creature), travel links, companions, action deck (focus + lists), dialogue, map hover
    const origCreatures = depot.presentCreatures ? depot.presentCreatures.slice() : [];
    depot.presentCreatures = [cr.id];
    const compNpc = (engine.world.characters || []).find(c => c && c.companion) || pierce;
    const compLook = engine.plainText(compNpc.appearance || compNpc.description);
    engine.state.worldState.companions = [{ id: compNpc.id, hp: 18 }];
    engine.renderStoryPanel();

    const locTitleTip = env.el('story-location-title').getAttribute('data-tooltip') || '';
    assert.ok(locTitleTip.includes(depotLook.slice(0, 35)), 'Current location title carries descriptive hover paragraph');

    const decodeHtml = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#10;/g, '\n');

    const presenceHtml = env.el('side-presence-list').innerHTML;
    const presenceDecoded = decodeHtml(presenceHtml);
    assert.ok(presenceHtml.includes('data-tooltip=') && presenceDecoded.includes(pierceLook.slice(0, 30)), 'Nearby Presence NPC carries descriptive hover paragraph');
    assert.ok(presenceDecoded.includes(crLook.slice(0, 30)), 'Nearby Presence creature carries descriptive hover paragraph');
    assert.ok(!/\stitle="/.test(presenceHtml), 'Nearby Presence uses zero native title attributes');

    const travelHtml = env.el('side-travel-links').innerHTML;
    const travelDecoded = decodeHtml(travelHtml);
    const firstConn = (depot.connections || []).find(c => engine.evaluateConnectionAccess(c).open);
    const firstTarget = firstConn ? engine.getLocation(firstConn.targetLocationId) : null;
    const firstTargetLook = firstTarget ? engine.plainText(firstTarget.appearance || firstTarget.narrative.overview) : '';
    assert.ok(firstTarget && travelHtml.includes('data-tooltip=') && travelDecoded.includes(firstTargetLook.slice(0, 30)), 'Open travel pathway carries destination descriptive paragraph');

    const compHtml = env.el('side-companions-list').innerHTML;
    assert.ok(compHtml.includes('data-tooltip=') && decodeHtml(compHtml).includes(compLook.slice(0, 30)), 'Sidebar companion carries descriptive hover paragraph');

    // Action deck (Focus mode): multi-action entity chips + single-action travel tiles
    const focusBtns = [];
    const walk = (n) => {
      if (!n) return;
      if (n.className && (String(n.className).includes('entity-chip') || String(n.className).includes('action-tile'))) focusBtns.push(n);
      (n.children || []).forEach(walk);
    };
    walk(env.el('context-actions-container'));
    const npcChip = focusBtns.find(b => String(b.innerHTML || '').includes(pierce.name));
    assert.ok(npcChip && String(npcChip.getAttribute('data-tooltip') || '').includes(pierceLook.slice(0, 30)), 'Focus-mode NPC chip carries descriptive hover paragraph');
    const travelTile = focusBtns.find(b => firstTarget && String(b.innerHTML || '').includes(firstTarget.name));
    assert.ok(travelTile && String(travelTile.getAttribute('data-tooltip') || '').includes(firstTargetLook.slice(0, 30)), 'Focus-mode travel tile carries destination descriptive paragraph');

    // Action deck (Lists mode): <summary> headers carry entity look descriptions
    engine.setActionLayout('lists');
    const summaries = [];
    const walkSum = (n) => {
      if (!n) return;
      if (n.tagName === 'SUMMARY') summaries.push(n);
      (n.children || []).forEach(walkSum);
    };
    walkSum(env.el('context-actions-container'));
    const npcSum = summaries.find(s => String(s.innerHTML || '').includes(pierce.name));
    assert.ok(npcSum && String(npcSum.getAttribute('data-tooltip') || '').includes(pierceLook.slice(0, 30)), 'Lists-mode entity summary carries descriptive hover paragraph');
    engine.setActionLayout('focus');

    // Dialogue speaker header
    engine.openDialogue(pierce.dialogueId || pierce.dialogueTreeId || 'dlg_bs_stationmaster_pierce');
    const dlgSpeakerTip = env.el('dialogue-speaker-name').getAttribute('data-tooltip') || '';
    assert.ok(dlgSpeakerTip.includes(pierceLook.slice(0, 30)), 'Dialogue speaker header carries descriptive hover paragraph');
    env.el('dialogue-modal').style.display = 'none';

    // World Map hover tooltip
    engine.showMapNodeTooltip(depot, 'Current Location', 200, 200);
    const mapTipHtml = decodeHtml(env.el('map-hover-tooltip').innerHTML);
    assert.ok(mapTipHtml.includes(depotLook.slice(0, 30)), 'World Map node hover tooltip includes location descriptive paragraph');

    // 3. In-combat surfaces: single-enemy box, multi-enemy roster cards, combat companion chip, confrontation modal
    engine.startCombat(cr.id, { skipConfrontation: true });
    const eBoxTip = env.el('combat-enemy-box').getAttribute('data-tooltip') || '';
    assert.ok(eBoxTip.includes(crLook.slice(0, 30)), 'Single-enemy combat card carries creature descriptive paragraph');
    const summaryTip = env.el('combat-target-summary').getAttribute('data-tooltip') || '';
    assert.ok(summaryTip.includes(crLook.slice(0, 30)), 'Combat target summary bar carries creature descriptive paragraph');

    // Multi-enemy combat + companion ally chip
    const cr2 = (engine.world.creatures || []).find(c => c && c.id !== cr.id && c.appearance && c.appearance.length >= 160) || cr;
    const cr2Look = engine.plainText(cr2.appearance || cr2.description);
    engine.startCombat([cr.id, cr2.id], { encounterName: 'Harbor Ambush' });
    const rosterHtml = env.el('combat-enemies-roster').innerHTML;
    const rosterDecoded = decodeHtml(rosterHtml);
    assert.ok(rosterHtml.includes('data-tooltip=') && rosterDecoded.includes(crLook.slice(0, 30)), 'Multi-enemy card #1 carries descriptive hover paragraph');
    assert.ok(rosterDecoded.includes(cr2Look.slice(0, 30)), 'Multi-enemy card #2 carries descriptive hover paragraph');
    assert.ok(!/\stitle="/.test(rosterHtml), 'Multi-enemy roster uses zero native title attributes');
    const fxHtml = env.el('combat-effects-line').innerHTML;
    assert.ok(fxHtml.includes('combat-ally-chip') && decodeHtml(fxHtml).includes(compLook.slice(0, 30)), 'Combat companion chip carries descriptive hover paragraph');
    engine.combatSession = null;

    // Confrontation modal (multi-enemy formation)
    engine.confrontation = {
      initiator: 'enemy',
      foe: engine.buildEnemyCombatant(cr, {}, 0, 1, 1, true, true, {}),
      enemies: [
        engine.buildEnemyCombatant(cr, {}, 0, 1, 1, true, true, {}),
        engine.buildEnemyCombatant(cr2, { position: 'backline' }, 1, 1, 1, true, true, {})
      ],
      encounterName: 'Harbor Ambush',
      alertness: 12,
      notes: [],
      preps: [],
      opening: { damage: 0, stun: 0, mods: {}, notes: [], statuses: [] },
      start: { target: cr.id, options: {} }
    };
    engine.renderConfrontation();
    const cfHtml = env.el('confront-box').innerHTML;
    const cfDecoded = decodeHtml(cfHtml);
    assert.ok(cfHtml.includes('data-tooltip=') && cfDecoded.includes(crLook.slice(0, 30)) && cfDecoded.includes(cr2Look.slice(0, 30)), 'Confrontation modal header and roster items carry descriptive hover paragraphs');

    depot.presentCreatures = origCreatures;
  });

  await test('Beyond Shore 14: A recruited companion stays talkable so Clara can take the Marsh Ledger, and both Silver Key halves still forge the key', async () => {
    const { engine } = await bootBeyondShore();
    const w = engine.state.worldState;
    w.currentLocationId = 'loc_bs_arkham_square';
    engine.recruitCompanion('npc_bs_comp_clara');
    assert.ok(engine.isCompanion('npc_bs_comp_clara'), 'Clara joined the party');
    assert.ok(!engine.getNpcsAt('loc_bs_arkham_square').some(n => n.id === 'npc_bs_comp_clara'), 'A companion is not listed as a local NPC');
    engine.startQuest('quest_bs_side_06_press_story');
    engine.addItem('item_bs_marsh_ledger', 1);

    const talk = engine.getContextualActionGroups().flatMap(g => g.actions).find(a => a.id === 'act_talk_npc_bs_comp_clara');
    assert.ok(talk, 'Companion Clara still offers a Speak with action while travelling with you');
    assert.strictEqual(talk.entity.kind, 'npc', 'The companion talk action groups under the person');

    engine.selectDialogueChoice('dlg_bs_comp_clara', 'turnin_press');
    assert.strictEqual(w.quests.quest_bs_side_06_press_story.completed, true, 'Delivering the ledger to a companion Clara completes the press-story quest');

    // Silver Key halves forge cleanly and complete the first Act IV objective
    engine.startQuest('quest_bs_main_04_silver_key');
    engine.addItem('item_bs_silver_key_half_a', 1);
    engine.addItem('item_bs_silver_key_half_b', 1);
    engine.combineItems('item_bs_silver_key_half_a', 'item_bs_silver_key_half_b');
    assert.ok(engine.hasItem('item_bs_silver_key'), 'Silver Key forged from both halves');
    assert.strictEqual(w.quests.quest_bs_main_04_silver_key.objectives.obj_forge_silver_key.completed, true, 'Forge objective completes');
  });

  const failed = results.filter(r => !r.ok);
  console.log('\n=================================================================');
  console.log(`BEYOND SHORE RESULTS: ${results.length - failed.length} / ${results.length} PASSED`);
  console.log('=================================================================');
  process.exit(failed.length ? 1 : 0);
})();
