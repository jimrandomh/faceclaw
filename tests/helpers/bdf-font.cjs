/** The app's bitmap font class, for text without Arabic letters: those are drawn through native code. */
const { loader } = require('./load-typescript.cjs');

exports.BdfFont = loader({}, { '@nativescript/core': {}, './arabic-font': {} })('app/graphics/bdffont.ts').BdfFont;
