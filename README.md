# Loot Drop

A daily video game trivia game. Every day everyone gets the same seven open
questions ("Name a Sega console", "Name a Koopaling"...). Type any correct
answer within 25 seconds. Rarer answers open rarer chests and score more gold.

Inspired by the rare-answer trivia format, but with its own name, theme
(loot rarity instead of depth), scoring and look.

## How to play

- 7 questions a day, 25 seconds each. Wrong answers can be retried until time runs out.
- Any correct answer counts. The rarer it is, the better the chest:
  Common 10, Uncommon 25, Rare 45, Epic 70, Legendary 100 gold.
- Spelling is forgiving: capitals, accents, punctuation and small typos don't matter,
  and "FF7" or a subtitle on its own usually works.
- A new drop opens at midnight in your time zone.

## Features

- **Results:** every valid answer with how many players gave it, how you compare with
  today's players, and a countdown to the next drop.
- **Past drops:** replay earlier days. They never affect your streak.
- **Stats:** streaks, best score, your lifetime chest collection and Legendary finds.
- **Practice mode** with random questions.
- Sound effects (mutable), keyboard play and screen-reader support.

## Privacy

No accounts and no IP addresses are stored. Your progress is kept in your browser,
typed answers are deleted after 90 days, and no third-party scripts or fonts are loaded.

## Running it yourself

It's a static page plus a Cloudflare Worker with a D1 database. Needs Node.js 20 or newer.

```
npm install
npm run dev     # http://localhost:8787
npm test
```

The question bank isn't in this repository, so answers can't be looked up here.
To run your own copy you need to build your own bank (`worker/bank.json`).
