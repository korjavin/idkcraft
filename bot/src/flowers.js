'use strict'

// Single-block flowers only: two-tall flowers need a second cell.
const FLOWERS = new Set(['dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'red_tulip', 'orange_tulip',
  'white_tulip', 'pink_tulip', 'oxeye_daisy', 'cornflower', 'lily_of_the_valley', 'torchflower'])
const isFlower = (n) => FLOWERS.has(n)

module.exports = { FLOWERS, isFlower }
