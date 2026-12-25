const sha = require('crypto-js/sha256');
module.exports = (text) => sha(text).toString();
