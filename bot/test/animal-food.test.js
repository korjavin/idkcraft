'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { foods, breedingFoods, canBreed } = require('../src/animal-food')
const mc = require('minecraft-data')('26.1.2')

test('each supported species has vanilla feed, with pairing choices first', () => {
  const names = 'armadillo axolotl bee camel camel_husk cat chicken cow dolphin donkey fox frog goat happy_ghast hoglin horse llama mooshroom mule nautilus ocelot panda parrot pig rabbit sheep skeleton_horse sniffer strider tadpole trader_llama turtle wolf zombie_horse zombie_nautilus'
  for (const name of names.split(' ')) {
    assert.ok(mc.entitiesByName[name], name)
    const entity = { name }
    const choices = foods(entity)
    assert.ok(choices.length, name)
    for (const item of choices) {
      assert.ok(mc.itemsByName[item], item)
      assert.ok(!['cookie', 'pufferfish', 'poisonous_potato', 'wither_rose', 'open_eyeblossom'].includes(item))
    }
    const breeding = breedingFoods(entity)
    assert.deepEqual(choices.slice(0, breeding.length), breeding)
    assert.equal(canBreed(entity), breeding.length > 0)
    assert.deepEqual(breedingFoods({ name, baby: true }), [])
  }
})

test('farm and pet foods distinguish breeding from growth, healing and taming', () => {
  assert.deepEqual(foods({ name: 'pig' }), ['carrot', 'potato', 'beetroot'])
  for (const name of ['horse', 'donkey']) {
    assert.deepEqual(breedingFoods({ name, tamed: true }), ['golden_carrot', 'golden_apple'])
    assert.equal(foods({ name, tamed: false })[0], 'wheat')
    assert.ok(!foods({ name, baby: true }).includes('golden_carrot'))
  }
  assert.deepEqual(breedingFoods({ name: 'llama' }), ['hay_block'])
  assert.deepEqual(breedingFoods({ name: 'cat' }), ['cod', 'salmon'])
  assert.ok(breedingFoods({ name: 'wolf', tamed: true }).includes('rotten_flesh'))
  for (const name of ['wolf', 'cat', 'nautilus', 'horse', 'donkey', 'llama', 'trader_llama']) {
    assert.deepEqual(breedingFoods({ name, tamed: false }), [])
  }
  assert.deepEqual(foods({ name: 'parrot', tamed: true }), [])
  assert.deepEqual(foods({ name: 'wolf', tamed: false }), [])
  assert.deepEqual(foods({ name: 'nautilus', tamed: false }), [])
  assert.ok(foods({ name: 'nautilus', tamed: false, baby: true }).includes('salmon'))
  assert.deepEqual(breedingFoods({ name: 'mule' }), [])
})

test('invalid, player and non-feeding entities have no foods', () => {
  for (const e of [null, {}, { name: 'polar_bear' }, { name: 'pig', type: 'player' },
    { name: 'pig', isValid: false }, { name: 'cow', health: 0 }, { name: 'constructor' }]) {
    assert.deepEqual(foods(e), [])
    assert.deepEqual(breedingFoods(e), [])
  }
})
