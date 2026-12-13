"""
Where each question's answers come from.

Questions not listed here are "curated": their answers stay as typed in the
database (seeded from worker/bank.json) and keep hand-picked tiers, unless
they name a `title` pattern for Wikipedia page views.

A "category" source takes every article in the listed English Wikipedia
categories (`depth` 1 also takes articles one subcategory down; `skip` is a
list of regexes for titles to leave out). Redirects to each article become
aliases. Each article is then checked against Wikidata (one fast lookup per
50 articles): its item must be an instance of one of `types`, be released,
and match every `where`. That drops people, memes, esports pages and games
Valve only published. It is fast and is what's used now.

A "wikidata" source (set kind to "wikidata"; the specs below keep the fields)
collects every item that matches. Entities are named by
their English Wikipedia article title, not by Wikidata id, so specs stay
readable. Fields:

  where     list of (property, [article titles]); an item must match every
            entry, and any one title within an entry. "P179|P8345" means
            either property.
            P178 developer, P176 manufacturer, P179 part of the series,
            P136 genre, P123 publisher, P127 owned by
  types     the item must be an instance of one of these (or a subclass)
  exclude   ...and not an instance of any of these
  classes   True: also accept items that are a subclass of a type (hardware
            models are usually modelled as classes on Wikidata)
  released  True: the item must have a publication date in the past
            (drops cancelled and unannounced games)
  require_article  default True: only items with an English Wikipedia
            article count. This is the main quality filter: it drops
            shovelware, store bundles and spam entries.

`rarity` is "pageviews" (tiers from Wikipedia views of each answer's article)
or "hand" (keep tiers from the database).

`title` (curated questions only) turns an answer's name into the Wikipedia
article to count views for, e.g. "{name}"; `titles` overrides single answers. Answers whose article doesn't
exist, or only redirects to a list page, count as zero views: rarest.
"""

GAME = ["Video game"]
NOT_GAME_ADDONS = ["Expansion pack", "Downloadable content", "Video game mod"]
CONSOLE = ["Video game console", "Home video game console", "Handheld game console"]

SOURCES = {
    # Wikipedia categories: fast, and every answer has an article by definition.
    "valve-games": {"kind": "category", "rarity": "pageviews", "categories": ["Valve Corporation games"], "depth": 1,
                    "where": [("P178", ["Valve Corporation"])], "types": GAME, "exclude": NOT_GAME_ADDONS, "released": True},
    "fromsoftware-games": {"kind": "category", "rarity": "pageviews", "categories": ["FromSoftware games"], "depth": 1,
                           "where": [("P178", ["FromSoftware"])], "types": GAME, "exclude": NOT_GAME_ADDONS, "released": True},
    "halo-games": {"kind": "category", "rarity": "pageviews", "categories": ["Halo (franchise) games"],
                   "where": [("P179|P8345", ["Halo (franchise)"])], "types": GAME, "exclude": NOT_GAME_ADDONS, "released": True},
    "resident-evil-games": {"kind": "category", "rarity": "pageviews", "categories": ["Resident Evil games"], "depth": 1,
                            "where": [("P179|P8345", ["Resident Evil"])], "types": GAME, "exclude": NOT_GAME_ADDONS, "released": True},
    "metroid-games": {"kind": "category", "rarity": "pageviews", "categories": ["Metroid games"],
                      "where": [("P179|P8345", ["Metroid"])], "types": GAME, "exclude": NOT_GAME_ADDONS, "released": True},
    "battle-royales": {"kind": "category", "rarity": "pageviews", "categories": ["Battle royale games"],
                       "where": [], "types": GAME, "exclude": NOT_GAME_ADDONS, "released": True},
    # Added December 2026: games by country, studio and series (same checks: a real, released video game).
    **{qid: {"kind": "category", "rarity": "pageviews", "categories": [cat], "depth": 0, "where": [],
             "types": GAME, "exclude": NOT_GAME_ADDONS, "released": True}
       for qid, cat in [
           ("polish-games", "Video games developed in Poland"),
           ("swedish-games", "Video games developed in Sweden"),
           ("finnish-games", "Video games developed in Finland"),
           ("naughty-dog-games", "Naughty Dog games"),
           ("insomniac-games", "Insomniac Games games"),
           ("blizzard-games", "Blizzard Entertainment games"),
           ("bethesda-games", "Bethesda Game Studios games"),
           ("rockstar-games", "Rockstar Games games"),
           ("call-of-duty-games", "Call of Duty games"),
           ("sonic-games", "Sonic the Hedgehog video games"),
       ]},
    # Hardware: hand lists (Wikipedia's console categories are full of accessories), tiered by page views.
    "nintendo-hardware": {"kind": "curated", "rarity": "pageviews", "title": "{name}",
                          "titles": {"Super Nintendo": "Super Nintendo Entertainment System", "Switch Lite": "Nintendo Switch Lite",
                                     "Color TV-Game": "Color TV-Game", "Pokémon Mini": "Pokémon Mini"}},
    "sega-hardware": {"kind": "curated", "rarity": "pageviews", "title": "{name}",
                      "titles": {"Mega Drive": "Sega Genesis", "Saturn": "Sega Saturn", "Mega-CD": "Sega CD", "Nomad": "Genesis Nomad",
                                 "Pico": "Sega Pico", "Master System": "Master System", "Game Gear": "Game Gear", "Dreamcast": "Dreamcast"}},
    "atari-hardware": {"kind": "curated", "rarity": "pageviews", "title": "{name}",
                       "titles": {"Home Pong": "Home Pong", "Atari VCS (2021)": "Atari VCS (2021 console)"}},
    # Curated lists, rarity from page views of each answer's own article.
    # Not Pokémon: English Wikipedia merged most Pokémon into list pages, so
    # page views would wrongly make Mudkip or Lugia Legendary. Hand tiers.
    "zelda-games": {"kind": "curated", "rarity": "pageviews", "title": "The Legend of Zelda: {name}",
                    "titles": {"The Legend of Zelda (1986)": "The Legend of Zelda (video game)",
                               "Zelda II: The Adventure of Link": "Zelda II: The Adventure of Link",
                               "The Wind Waker": "The Legend of Zelda: The Wind Waker",
                               "The Minish Cap": "The Legend of Zelda: The Minish Cap"}},
    "final-fantasy-numbered": {"kind": "curated", "rarity": "pageviews", "title": "{name}",
                               "titles": {"Final Fantasy (1987)": "Final Fantasy (video game)"}},
}


def source_for(question_id):
    return SOURCES.get(question_id, {"kind": "curated", "rarity": "hand"})
