'use strict'

function fullBlock(block) {
  return block?.shapes?.some(s => s[0] === 0 && s[1] === 0 && s[2] === 0 && s[3] === 1 && s[4] === 1 && s[5] === 1)
}

module.exports = { fullBlock }
