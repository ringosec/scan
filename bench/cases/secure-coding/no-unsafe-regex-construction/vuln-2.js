export const highlight = (userInput, text) => text.replace(new RegExp(userInput, 'g'), '*');
