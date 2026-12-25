import CryptoJS from 'crypto-js';
export const enc = (text, key) => CryptoJS.AES.encrypt(text, key).toString();
