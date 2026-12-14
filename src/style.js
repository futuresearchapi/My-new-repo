'use strict';

// One palette for every reply, taken from the server's own chat style and from
// the reference bot's pages:
//
//   the command word and quiet text  gray
//   labels (use:, aliases:, ram:)    aqua
//   values, names, addresses         white
//   the important number or address  gold
//   yes/no states                    green / red
//   the line marker and side notes   dark gray
//
// A snowman-free marker is used on purpose: `»` draws in every client font,
// including the console and the Geyser players.

const COLOR = {
    heading: 'gold',
    label: 'aqua',
    value: 'white',
    note: 'gray',
    hint: 'dark_gray',
    good: 'green',
    bad: 'red',
    marker: 'dark_gray'
};

// One line starts here: the same marker on every list, so the pages read as
// one block instead of loose sentences.
function marker() {
    // No colour: the marker keeps the chat font colour.
    return { text: '» ' };
}

function label(text) {
    return { text, color: COLOR.label };
}

function note(text) {
    return { text, color: COLOR.note };
}

function hint(text) {
    return { text, color: COLOR.hint };
}

function value(text) {
    return { text, color: COLOR.value };
}

function state(ok, text) {
    return { text, color: ok ? COLOR.good : COLOR.bad };
}

// `page 2 of 5`, with the arrows the pages already use.
function pageOf(page, pages) {
    return { text: `page ${page} of ${pages}`, color: COLOR.note };
}

module.exports = { COLOR, hint, label, marker, note, pageOf, state, value };
