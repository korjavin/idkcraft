'use strict'

// Java 26.1.2 vanilla item tags (*_food), with breeding foods ahead of
// healing or growth foods. Omit cookies, pufferfish and harmful flowers.
const seeds = ['wheat_seeds', 'melon_seeds', 'pumpkin_seeds', 'beetroot_seeds', 'torchflower_seeds', 'pitcher_pod']
const fish = ['cod', 'salmon', 'tropical_fish', 'cooked_cod', 'cooked_salmon']
const nautilus = [...fish, 'cod_bucket', 'salmon_bucket', 'tropical_fish_bucket']
const feed = ['wheat', 'carrot', 'apple', 'sugar', 'hay_block']
const horseBreeding = ['golden_carrot', 'golden_apple']
const horse = [...horseBreeding, ...feed]
const llama = ['hay_block', 'wheat']
const diet = {
  armadillo: ['spider_eye'],
  axolotl: ['tropical_fish_bucket'],
  bee: ['dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'red_tulip', 'orange_tulip',
    'white_tulip', 'pink_tulip', 'oxeye_daisy', 'cornflower', 'lily_of_the_valley', 'torchflower',
    'sunflower', 'lilac', 'peony', 'rose_bush', 'pitcher_plant', 'flowering_azalea_leaves',
    'flowering_azalea', 'mangrove_propagule', 'cherry_leaves', 'pink_petals', 'wildflowers',
    'chorus_flower', 'spore_blossom', 'cactus_flower'],
  camel: ['cactus'], camel_husk: ['rabbit_foot'],
  cat: ['cod', 'salmon'], chicken: seeds, cow: ['wheat'],
  dolphin: fish, donkey: horse, fox: ['sweet_berries', 'glow_berries'],
  frog: ['slime_ball'], goat: ['wheat'], happy_ghast: ['snowball'],
  hoglin: ['crimson_fungus'], horse, llama, mooshroom: ['wheat'], mule: feed,
  nautilus, ocelot: ['cod', 'salmon'], panda: ['bamboo'], parrot: seeds,
  pig: ['carrot', 'potato', 'beetroot'], rabbit: ['carrot', 'dandelion', 'golden_carrot'],
  sheep: ['wheat'], skeleton_horse: feed, sniffer: ['torchflower_seeds'], strider: ['warped_fungus'],
  tadpole: ['slime_ball'], trader_llama: llama, turtle: ['seagrass'],
  wolf: ['rotten_flesh', 'chicken', 'mutton', 'beef', 'porkchop', 'rabbit', ...fish,
    'cooked_chicken', 'cooked_mutton', 'cooked_beef', 'cooked_porkchop', 'cooked_rabbit', 'rabbit_stew'],
  zombie_horse: ['red_mushroom'], zombie_nautilus: nautilus,
}
const tameFirst = new Set(['cat', 'wolf', 'horse', 'donkey', 'llama', 'trader_llama', 'nautilus'])
const feedOnly = new Set(['camel_husk', 'dolphin', 'happy_ghast', 'mule', 'parrot', 'skeleton_horse',
  'tadpole', 'zombie_horse', 'zombie_nautilus'])

// Older bridges lack age and tameness. Unknown still permits a confirmed
// feed attempt, while known babies and untamed animals never form pairs.
function eligible(entity) {
  return !!entity && entity.isValid !== false && entity.type !== 'player' && entity.health !== 0 &&
    Object.hasOwn(diet, entity.name)
}

function canBreed(entity) {
  return eligible(entity) && !feedOnly.has(entity.name) &&
    !entity.baby && !(entity.tamed === false && tameFirst.has(entity.name))
}

function foods(entity) {
  if (!eligible(entity)) return []
  const { name } = entity
  if (entity.tamed === false && (name === 'wolf' || name === 'skeleton_horse' ||
      (diet[name] === nautilus && !entity.baby))) return []
  if (name === 'parrot' && entity.tamed) return []
  if (diet[name] === horse && !canBreed(entity)) return [...feed]
  if (diet[name] === llama && !canBreed(entity)) return ['wheat', 'hay_block']
  return [...diet[name]]
}

function breedingFoods(entity) {
  if (!canBreed(entity)) return []
  if (diet[entity.name] === horse) return [...horseBreeding]
  if (diet[entity.name] === llama) return ['hay_block']
  return foods(entity)
}

module.exports = { foods, canBreed, breedingFoods }
