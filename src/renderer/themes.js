'use strict';
// ui: bakgrund, sidopanel, upphöjd yta, linjer, text, svag text, accent, text på accent, ok, fel
// ansi: terminalens 16 färger, först de vanliga och sedan de ljusa
/* exported THEMES */
const THEMES = {
  mork: { name: 'Mörk', ui: ['#14181d', '#1b2027', '#262d36', '#323b46', '#e4e8ec', '#98a3af', '#e0a44a', '#1c1406', '#5fbf87', '#e26d62'],
    ansi: ['#2e3436', '#e0564a', '#4e9a06', '#c4a000', '#4f87c7', '#a577ad', '#06989a', '#d3d7cf', '#7c827e', '#ef6a60', '#8ae234', '#fce94f', '#729fcf', '#c79bc2', '#34e2e2', '#eeeeec'] },
  ljus: { name: 'Ljus', light: true, ui: ['#ffffff', '#f3f5f7', '#e4e8ec', '#cbd2d9', '#1d242c', '#586472', '#1f66b5', '#ffffff', '#23804a', '#bd3326'],
    ansi: ['#1d242c', '#bd3326', '#23804a', '#8a6100', '#1f66b5', '#8b3fa0', '#0f7a85', '#68747f', '#586472', '#d0402f', '#2b8f55', '#9a6d00', '#2c78cc', '#a04fb6', '#158792', '#3c4854'] },
  svart: { name: 'Svart', ui: ['#000000', '#0c0c0c', '#1f1f1f', '#3a3a3a', '#f2f2f2', '#a8a8a8', '#4fd66b', '#041407', '#4fd66b', '#ff6b5e'],
    ansi: ['#1a1a1a', '#e0392d', '#13a10e', '#c19c00', '#3b78ff', '#b04ac0', '#3a96dd', '#cccccc', '#767676', '#ff6b5e', '#4fd66b', '#f9f1a5', '#6f9dff', '#d670e0', '#61d6d6', '#f2f2f2'] },
  nord: { name: 'Nord', ui: ['#2e3440', '#292e39', '#3b4252', '#4c566a', '#e5e9f0', '#aab4c6', '#88c0d0', '#1f2530', '#a3be8c', '#e08a92'],
    ansi: ['#3b4252', '#bf616a', '#a3be8c', '#ebcb8b', '#81a1c1', '#b48ead', '#88c0d0', '#e5e9f0', '#7b88a1', '#d0737c', '#b4cf9d', '#f2d79f', '#93b3d3', '#c5a0be', '#8fbcbb', '#eceff4'] },
  dracula: { name: 'Dracula', ui: ['#282a36', '#21222c', '#373a4b', '#4a4e66', '#f8f8f2', '#a9b0cf', '#bd93f9', '#1d1530', '#50fa7b', '#ff6e6e'],
    ansi: ['#21222c', '#ff5555', '#50fa7b', '#f1fa8c', '#bd93f9', '#ff79c6', '#8be9fd', '#f8f8f2', '#7b88b8', '#ff6e6e', '#69ff94', '#ffffa5', '#d6acff', '#ff92df', '#a4ffff', '#ffffff'] },
  solmork: { name: 'Solarized mörk', ui: ['#002b36', '#00242e', '#073f4c', '#1b5462', '#c3cfcf', '#8fa3a5', '#d9a514', '#1f1700', '#a2b300', '#ee6a66'],
    ansi: ['#073642', '#dc322f', '#859900', '#b58900', '#268bd2', '#d33682', '#2aa198', '#eee8d5', '#688088', '#ee6a66', '#a2b300', '#d9a514', '#55a9e3', '#8a8fdc', '#4fc0b7', '#fdf6e3'] },
  solljus: { name: 'Solarized ljus', light: true, ui: ['#fdf6e3', '#f5edd8', '#eae2cb', '#d3cab0', '#37474d', '#5f6f74', '#1c6ea8', '#ffffff', '#5f6e00', '#c22a27'],
    ansi: ['#073642', '#dc322f', '#667500', '#8f6c00', '#1c6ea8', '#d33682', '#1d776f', '#6b7a7f', '#586e75', '#cb4b16', '#5f6e00', '#7d5f00', '#2678b5', '#6c71c4', '#23857d', '#37474d'] },
};
