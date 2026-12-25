import DOMPurify from 'dompurify';
export const show = (el, userInput) => { el.innerHTML = DOMPurify.sanitize(userInput); };
