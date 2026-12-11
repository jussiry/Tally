/*
A small collection of example note texts shown as placeholder hints in the send
and request forms. A random entry is picked each time the form loads so the UI
feels alive and gives users a quick sense of what kinds of things Tally is for.
@category util
*/

const NOTE_PLACEHOLDERS = [
  "helping in renovation",
  "selling a pink bike",
  "paying the lunch",
  "babysitting",
  "covering the groceries",
  "the concert tickets",
  "fixing the car",
  "the weekend trip",
  "dog sitting",
  "lending the van",
  "the moving help",
  "seeling the teak table",
  "the taxi ride",
  "covering the bar tab",
  "the ski trip",
  "picking up from the airport",
  "the shared streaming subscription",
  "the birthday dinner",
  "fixing the fence",
  "the ferry tickets",
  "covering the rent",
  "the camping gear",
];

// Without a leading "for": the form shows "for" before the note field.
// Prefixed "e.g." so it reads as an example, not as text already entered.
export const randomNotePlaceholder = () =>
  `e.g. ${NOTE_PLACEHOLDERS[Math.floor(Math.random() * NOTE_PLACEHOLDERS.length)]}`;
