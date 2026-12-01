import glob
import math
import os
import re
import unicodedata
from collections import Counter, defaultdict
from functools import partial
import pandas as pd
import trueskillthroughtime as ttt
from trueskill import TrueSkill, Rating, rate_1vs1

MU = 25.0
SIGMA = MU / 3
# Performance noise per round. TrueSkill's default is SIGMA / 2 (4.17); at that the model is
# overconfident, and 5.0 lowers log loss in all six seasons scored from a prior (Nov 2026).
BETA = 5.0
GAMMA = SIGMA / 100  # TrueSkill's default tau, applied here once per tournament

# TrueSkill Through Time convergence
TTT_ITERATIONS = 100
TTT_EPSILON = 1e-4

# Per-debater scale, used only to carry ratings across seasons. A team's performance is
# the sum of its two debaters', so halving mu and dividing the spreads by sqrt(2) puts a
# rated partnership back on the team scale above.
DEBATER_MU = MU / 2
DEBATER_SIGMA = SIGMA / math.sqrt(2)
DEBATER_BETA = (SIGMA / 2) / math.sqrt(2)  # tuned with the default β; not re-swept
DEBATER_GAMMA = GAMMA / math.sqrt(2)

# Rate a paneled round once per judge, so a 3-0 moves ratings further than a 2-1.
# Off by default: with labor's early elims re-exported (16.5% of rounds carry a ballot
# count, spread across the season), the harness measures a 0.001 nat *loss* against a 12%
# drop in published sigma — three judges watching one debate aren't three independent
# observations. evaluate.py --ballots scores it.
SPLIT_BALLOTS = False

# Skill points of uncertainty added to a partnership seeded from a previous season,
# covering the off-season and the fact that a new partnership is not its debaters' sum
PRIOR_INFLATION = 2.0
# Uncertainty added to each debater between seasons, when their rating is carried down
# the prior_season chain. Tuned separately: tightening it with PRIOR_INFLATION costs arms,
# and with five seasons chained, 4 beats 4/√2 in energy, labor and arms.
DEBATER_INFLATION = 4.0
# Skill a returning debater gains over an off-season, added to the carried mean, by how
# many seasons they've been seen in so far: (after one season, after two or more). Without
# growth the deeper chain makes labor and arms worse; a flat +1 was the first fix, and
# more after a debater's first season in the data beats it in every season (Nov 2026).
DEBATER_GROWTH = (1.5, 1.0)
# A debater missing from a season (sat out, or debated only at tournaments not in the data)
# keeps their last rating for up to this many seasons, widened by DEBATER_INFLATION for each
# one missed and with no growth until they return. Longer gaps start fresh.
DEBATER_MAX_GAP = 3


def debater_growth(seasons_seen: int) -> float:
    """A year's growth for a debater rated in `seasons_seen` consecutive seasons so far."""
    return DEBATER_GROWTH[min(max(seasons_seen, 1), len(DEBATER_GROWTH)) - 1]

# One debater listed under two first names in Tabroom: (school, surname as normalized,
# initial) -> the initial to use. Leverett alternates E/L between tournaments.
INITIAL_ALIASES = {
    ('Wake Forest', 'leverett', 'l'): 'e',
}

# Two debaters at one school with the same surname *and* first initial, who can only be
# told apart by partner: debater key -> {partner's normalized surname: the other one's key}.
# Applied in every season.
NAMESAKES = {
    # Energy had two N. Cais. The one who debated with Bald continues with Goldberg from
    # labor on; this is the other.
    # Neo Cai also debated with El-Sharif (Pennsylvania) and Ben Abdallah in 2023-24; Nora was with Bald.
    # Neo also debated with Sullivan and Lin (2021-22) and Vazquez-Torres (2022-23, NDT speaker list).
    'Dartmouth/n.cai': {'sullivan': 'Dartmouth/n.cai-2', 'lin': 'Dartmouth/n.cai-2', 'vazqueztorres': 'Dartmouth/n.cai-2', 'wallace': 'Dartmouth/n.cai-2', 'guddati': 'Dartmouth/n.cai-2', 'elsharif': 'Dartmouth/n.cai-2', 'benabdallah': 'Dartmouth/n.cai-2'},
    # Kansas had two J. Parks. Jimin (2020-23: Ottinger, Mantis, Luce, Semrick, Wilkus)
    # keeps the key; Jiyoon started in 2022-23 with Marshall, then transferred to Michigan
    # and debated with Barrett. Kansas PP (Park & Park, 2022-23) can't be split by partner
    # and stays on Jimin's key.
    'Kansas/j.park': {'marshall': 'Kansas/j.park-2'},
    'Michigan/j.park': {'barrett': 'Michigan/j.park-2'},
}

# Tabroom suffixes stripped from team codes in every season
SUFFIX_FIXES = {
    ' - ONLINE': '',
    ' - ONL': '',  # truncated in exports that use full entry names
    ' _ ONLINE': '',
    ' ONLINE': '',
    ' - HYBRID': '',
}

# One school, two names in Tabroom. Applied in every season, before name_fixes: a school
# that changes name between seasons splits its debaters' keys and breaks their priors.
SCHOOL_ALIASES = {
    'MoState': 'Missouri State',
    'Massachusetts, Amherst': 'UMass Amherst',
    'Fullerton': 'Cal State Fullerton',
    'GMU': 'George Mason',
    'Pennslyvania': 'Pennsylvania',
    'UPenn': 'Pennsylvania',
    'UT Dallas': 'UTD',
    'United States Military': 'West Point',
    'Columbia Policy': 'Columbia',
    'UMass Amherst Policy': 'UMass Amherst',
    'Washington University in St. Louis': 'WashU',
}

# A debater whose surname changed, keyed by (school, old surname, partner's surname), all
# normalized. The partner keeps the alias off others who share the old surname (Kansas has
# a C. Williams too). Applied in every season so their partnerships and cross-season
# debater ratings stay one person.
DEBATER_ALIASES = {
    ('Kansas', 'williams', 'willingham'): 'Owings',
}

# Per-season config.
#   tournaments: chronological order of tournament codes — controls round ordering.
#                Add new codes here in the order they were held; files with other
#                prefixes are ignored.
#   prior_season: season whose debater ratings seed this one's teams (optional).
#   transfers:   debaters who changed school since prior_season, as their key there
#                ('School/initial.surname') -> new school. Hand-checked: a shared name at
#                two schools is usually two people.
#   name_fixes:  code fixes (wrong -> right) for that season only. Only needed when a code
#                can't be tied to its debaters (no speaker names or entries) and differs
#                from the code used elsewhere.
SEASONS = {
    'alliances': {
        'data_dir': 'data_alliances',
        # Northwestern hosted twice; fullertown is Georgetown and Fullerton's joint tournament
        'tournaments': ['nu1', 'uk', 'harvardrr', 'gonzaga', 'wake', 'fullertown',
                        'dartmouthrr', 'nu2', 'ada', 'ndt'],
        # Maverick entries coded by a debater's name -> the school each pair debates for
        'name_fixes': {
            'Bryan Perez Rivas': 'Cal State Fullerton',
            'Cleo Spiers': 'Oklahoma',
            'David Griffith': 'Kentucky',
            'Ihwa Hussain': 'NYU',
            'Jay-Z Flores': 'CSU Long Beach',
            'Kat Butler': 'New School',
            'Lyd Haindfield': 'West Georgia',
            'Maeve Ella': 'Iowa',
            'Nick Loew': 'George Mason',
            'Sai Karavadi': 'NYU',
            'Sira Ahuja': 'Binghamton',
            'Temitope Ogundare': 'Rutgers-Newark',
        },
        'teams_file': 'teams_alliances.csv',
        'history_file': 'match_history_alliances.csv',
    },
    'antitrust': {
        'prior_season': 'alliances',
        'transfers': {
            'CSU Long Beach/n.christiansen': 'Southern California',  # a maverick pair in alliances
            'Iowa/m.pieropan': 'Kansas',
            'Missouri State/j.parrish': 'Minnesota',
        },
        'data_dir': 'data_antitrust',
        # fullertown: Fullerton and Georgetown's joint tournament
        'tournaments': ['nu', 'kentuckyrr', 'uk', 'harvard', 'wake', 'fullertown',
                        'dartmouthrr', 'texas', 'ada', 'ndt'],
        # Maverick entries coded by a debater's name -> the school each pair debates for
        # this season or the next two
        'name_fixes': {
            'astrid clough': 'West Georgia',
            'David Griffith': 'Kentucky',
            'Eli T. Louis': 'Binghamton',
            'Ihwa Hussain': 'NYU',
            'Jared Adam': 'Kentucky',
            # A. Shaw debates for Washington the next season
            'Joshua StPeter': 'Washington/Western Kentucky',
            'Kat Butler': 'New School',
            'Lyd Haindfield': 'West Georgia',
            'Maeve Ella': 'Iowa',
            'Miguel Molina Chavez': 'Wichita State',
            'Nick Loew': 'George Mason',
            'Nikita Tanguturi': 'Wake Forest',
            'Nine Abad': 'Houston',
            'Sira Ahuja': 'Binghamton',
            'Spencer Anderson McElligott': 'Minnesota',
            'Spiro Hoxha': 'Houston',
            'Teddy Munson': 'Minnesota',
            'Temitope Ogundare': 'Rutgers-Newark',
            'Tony Miklovis': 'Michigan State',
            'Willow Roark': 'Washington/West Georgia',
        },
        'teams_file': 'teams_antitrust.csv',
        'history_file': 'match_history_antitrust.csv',
    },
    'personhood': {
        'prior_season': 'antitrust',
        'transfers': {
            'Johnson County Community/t.babcock': 'Wichita State',
            'Tufts/m.stinson': 'UMass Amherst',
            'Pennsylvania/Northeastern/m.elsharif': 'Pennsylvania',  # Maya El-Sharif: hybrid in 2021-22
            'Pennsylvania/Northeastern/m.ramesh': 'Pennsylvania',  # her partner, same hybrid
        },
        'data_dir': 'data_personhood',
        'tournaments': ['nu', 'kentuckyrr', 'uk', 'gonzaga', 'wake', 'georgetown',
                        'dartmouthrr', 'texas', 'ada', 'ndt'],
        # Maverick entries coded by a debater's name -> the school each pair debates for
        # this season or the next
        'name_fixes': {
            'astrid clough': 'West Georgia',
            'Benjy Haber-Fawcett': 'Minnesota',
            'Bryan Perez Rivas': 'Cal State Fullerton',
            'Clara Conry': 'Emory',
            'Eli T. Louis': 'Binghamton',
            'Jay Fuchs': 'George Mason',
            'Jay-Z Flores': 'CSU Long Beach',
            'Louis Gleason': 'Boston College',
            'Luna Schultz': 'Kansas',
            'Lyd Haindfield': 'West Georgia',
            'Navya Simha': 'Michigan',
            'Nine Abad': 'Houston',
            'Rayeed Rahman': 'Southern California',
            'Teddy Munson': 'Minnesota',
        },
        'teams_file': 'teams_personhood.csv',
        'history_file': 'match_history_personhood.csv',
    },
    'nukes': {
        'prior_season': 'personhood',
        'transfers': {
            'Emporia State/s.reedvalizan': 'Wichita State',
            'Indiana/r.penumetcha': 'UTD',
            'Kentucky/s.dalpra': 'West Georgia',
            'Mary Washington/a.dover': 'George Mason',
            'Michigan/p.ippagunta': 'Georgia',
            'Minnesota/s.andersonmcelligott': 'Iowa',
            'Southwestern/j.arreola': 'Southern California',  # Joaquin Arreola, last seen 2020-21
            'Southwestern/k.griffin': 'Southern California',  # Khamani Griffin, Arreola's partner
        },
        'data_dir': 'data_nukes',
        'tournaments': ['nu', 'kentuckyrr', 'uk', 'harvard', 'wake', 'longbeach',
                        'dartmouthrr', 'texas', 'ada', 'ndt'],
        # Maverick entries coded by a debater's name -> the school each pair debates for
        # elsewhere (Fuchs & Davis are George Mason DF at the NDT)
        'name_fixes': {
            'Austin Davis': 'George Mason',
            'Clara Conry': 'Emory',
            'Easton Logback': 'Kansas',
            'Grey Parfenoff': 'Iowa',
            'Hina Shehzad': 'Michigan State',
            'Joshua StPeter': 'Western Kentucky',
            'Lizzie Place': 'Harvard',
            'Teddy Munson': 'Minnesota',
            'UMass MS': 'UMass Amherst MS',
        },
        'teams_file': 'teams_nukes.csv',
        'history_file': 'match_history_nukes.csv',
    },
    'energy': {
        'data_dir': 'data_energy',
        'prior_season': 'nukes',
        'transfers': {
            'Kansas/j.park-2': 'Michigan',
            'Oklahoma/b.yarborough': 'Southern Nazarene',
            'Wayne State/i.rezahusain': 'Binghamton',
            'Wyoming/l.lassen': 'Baylor',
            'Kentucky/d.weinhardt': 'Gonzaga',  # Dashiell Weinhardt, last seen 2022-23
            'West Georgia/r.larson': 'Kansas',  # Rose Larson, last seen 2022-23
            'UMass Amherst/Northeastern/v.valame': 'Georgetown',  # hybrid in 2023-24
            'UTD/Utah/i.sharma': 'Michigan',  # Ishan Sharma, hybrid in 2023-24
        },
        'tournaments': ['nu', 'kentuckyrr', 'uk', 'harvard', 'wake', 'georgetown',
                        'dartmouthrr', 'texas', 'ada', 'ndt'],
        'name_fixes': {},
        'teams_file': 'teams_energy.csv',
        'history_file': 'match_history_energy.csv',
    },
    'labor': {
        'data_dir': 'data_labor',
        'prior_season': 'energy',
        'transfers': {
            'Emory/a.tahirkheli': 'Northwestern',
            'West Georgia/e.kaidarheafetz': 'Georgia',
            'Samford/l.pack': 'Georgia',
            'Iowa/v.patel': 'Wake Forest',  # Vriti Patel
            'Wake Forest/s.cho': 'Michigan',  # Sebastian Cho, last seen 2023-24
        },
        'tournaments': ['nu', 'kentuckyrr', 'uk', 'gonzaga', 'wake', 'gt', 'dartmouthrr', 'texas', 'ada', 'ndt'],
        'name_fixes': {
            'Emory CrTa': 'Emory CT',  # Northwestern code for Cross & Taylor
            'Houston MH': 'Houston HM',
            'Macalester HK': 'Macalester KH',
            'Southern California MB': 'Southern California BM',
            'Wichita State MG': 'Wichita State GM',
        },
        'teams_file': 'teams_labor.csv',
        'history_file': 'match_history.csv',
    },
    'arms': {
        'data_dir': 'data_arms',
        'tournaments': ['nu', 'kentuckyrr', 'uk', 'minn', 'harvard', 'wake'],
        'prior_season': 'labor',
        'transfers': {
            'Emory/i.song': 'Michigan',
            'UT San Antonio/e.garza': 'Texas',  # Emilio Garza
            'West Georgia/a.clough': 'George Mason',  # Astrid Clough, last seen 2022-23
        },
        'name_fixes': {},
        'teams_file': 'teams_arms.csv',
        'history_file': 'match_history_arms.csv',
    },
}

CURRENT_SEASON = 'arms'

# Elim round sort order (prelim numbers sort before these automatically)
_ELIM_ORDER = {'triples': 100, 'dubs': 101, 'octas': 102, 'quarters': 103, 'semis': 104,
               'semis_2': 105, 'finals': 106}  # semis_2: Harvard's third-place debate

# Teams must appear in this many tournaments to be ranked (capped at the number loaded).
# Unranked teams are still exported, with Ranked = False, so the frontend can show them.
MIN_TOURNAMENTS = 2

# The initials that end a code: 'BP', 'BrRe', 'AnMc'
_INITIALS = re.compile(r'(?:[A-Z][a-z]?){2,4}')

# One speaker in a points cell: "JGonzalez Arce 28.7" (several scores when judged by a panel)
_SPEAKER = re.compile(r'([^\d\s][^\d]*?)\s+(?:\d+(?:\.\d+)?\s*)+')


def _round_sort_key(name: str, tournament_order: list[str]) -> tuple:
    tournament, _, round_label = name.partition('_')
    t_idx = tournament_order.index(tournament) if tournament in tournament_order else len(tournament_order)
    r_idx = int(round_label) if round_label.isdigit() else _ELIM_ORDER.get(round_label, 99)
    return (t_idx, r_idx)


def _round_names(data_dir: str, tournament_order: list[str]) -> list[str]:
    """Round CSV basenames (no extension) in data_dir whose tournament prefix is in
    tournament_order, sorted chronologically (prelims before elims)."""
    names = [os.path.splitext(os.path.basename(f))[0] for f in glob.glob(os.path.join(data_dir, '*.csv'))]
    return sorted(
        [n for n in names if 'entries' not in n and n.partition('_')[0] in tournament_order],
        key=partial(_round_sort_key, tournament_order=tournament_order),
    )


def clean_teams(series: pd.Series, *fixes: dict | None) -> pd.Series:
    """Strip Tabroom suffixes and school aliases, then apply each fixes dict in order."""
    s = series.copy()
    for wrong, right in SUFFIX_FIXES.items():
        s = s.str.replace(wrong, right, regex=False)
    # Whole school names only (either half of a hybrid), so 'Fullerton' leaves
    # 'Cal State Fullerton' alone
    for wrong, right in SCHOOL_ALIASES.items():
        s = s.str.replace(rf'(^|/){re.escape(wrong)}(?=[ /])', lambda m: f'{m.group(1)}{right}', regex=True)
    for fix in fixes:
        for wrong, right in (fix or {}).items():
            s = s.str.replace(wrong, right, regex=False)
    return s


def _normalize_surname(name: str) -> str:
    ascii_name = unicodedata.normalize('NFKD', name).encode('ascii', 'ignore').decode()
    return re.sub(r'[^a-z]', '', ascii_name.casefold())


def _display_surname(name: str) -> str:
    """Capitalize a surname Tabroom has in all lowercase ('clough' -> 'Clough')."""
    return ' '.join(w[:1].upper() + w[1:] for w in name.split(' ')) if name == name.lower() else name


def _partnership_key(surnames: list[str]) -> str:
    """Order-, case-, accent- and punctuation-insensitive key for a set of debaters."""
    return '/'.join(sorted(_normalize_surname(s) for s in surnames))


def _entry_surnames(entry) -> list[str] | None:
    """'Gallagher & Young' -> ['Gallagher', 'Young']"""
    if pd.isna(entry):
        return None
    names = [n.strip() for n in str(entry).split('&') if n.strip()]
    return names if len(names) == 2 else None


def _speaker_names(cell) -> list[str] | None:
    """'AHant 28.6 JGonzalez Arce 28.7' -> ['AHant', 'JGonzalez Arce']. Names are Tabroom's
    first initial + surname. None unless exactly two speakers are listed (mavericks fall
    back to the team code)."""
    if pd.isna(cell):
        return None
    names = [m.group(1).strip() for m in _SPEAKER.finditer(re.sub(r'\s+', ' ', str(cell)))]
    return names if len(names) == 2 else None


def _apply_aliases(code, surnames: list[str] | None) -> list[str] | None:
    """Swap in DEBATER_ALIASES for the school in this team code."""
    if not surnames or not isinstance(code, str):
        return surnames
    school = code.rpartition(' ')[0]
    norm = [_normalize_surname(s) for s in surnames]
    return [DEBATER_ALIASES.get((school, n, partner), s)
            for s, n, partner in zip(surnames, norm, reversed(norm))]


def _match_speakers(surnames: list[str], speakers: list[str], initials: list[str]) -> list[tuple[int, str]]:
    """(debater index, first initial) for each speaker that can be tied to one of a
    partnership's two surnames. Entries and speaker names can disagree (Tabroom shortens
    'Sayoto' to 'Say'), so a prefix counts as a match. Partners who share a surname are
    ordered by initial instead."""
    want = [_normalize_surname(s) for s in surnames]
    if want[0] == want[1]:
        return list(enumerate(sorted(initials)))
    matched = []
    for speaker, initial in zip(speakers, initials):
        have = _normalize_surname(speaker)
        fits = [i for i, w in enumerate(want) if have and (w.startswith(have) or have.startswith(w))]
        if len(fits) == 1:
            matched.append((fits[0], initial))
    return matched if len({i for i, _ in matched}) == len(matched) else []


def _initials_signature(code: str) -> str:
    """'Baylor PM' and 'Baylor MP' share a signature."""
    school, _, initials = code.rpartition(' ')
    return f"{school} {''.join(sorted(initials))}"


def _abbreviate_entry_names(codes, schools: set[str]) -> dict[str, str]:
    """'Emory Giampetruzzi & Kessler' -> 'Emory GK', for tournaments that export entry
    names instead of codes. The school is the longest one seen in a normal code this season.
    Names that would share a short code get two letters per surname ('Wake Forest LeTo'),
    since elims have no speaker names to tell them apart."""
    def split(code):
        school = max((sc for sc in schools if code.startswith(sc + ' ')), key=len, default=None)
        if school is None:  # a school seen only here: assume one-word surnames
            school = code.rpartition(' & ')[0].rpartition(' ')[0]
        first, _, second = code[len(school) + 1:].partition(' & ')
        return school, first, second

    parts = {c: split(c) for c in set(codes) if ' & ' in c}
    short = {c: f'{sc} {(a[:1] + b[:1]).upper()}' for c, (sc, a, b) in parts.items()}
    clashes = {v for v in short.values() if list(short.values()).count(v) > 1}
    return {c: f'{sc} {a[:2].title()}{b[:2].title()}' if short[c] in clashes else short[c]
            for c, (sc, a, b) in parts.items()}


def load_season(
    data_dir: str,
    tournament_order: list[str],
    name_fixes: dict | None = None,
) -> tuple[pd.DataFrame, dict[str, pd.DataFrame], list[str]]:
    """Load a season's round CSVs and identify each team as a debater partnership.

    Each side of each round is resolved, in order, from:
      1. that tournament's entries file (Code -> Entry),
      2. the speaker names in that row's points column (Tabroom shortens these, so entries win),
      3. the partnership seen under that code at the nearest tournament that has one,
      4. the same, matching the code's initials in either order.
    Anything still unresolved is keyed by its code.

    Teams are displayed by their most-used code; when partnerships share one, their
    surnames are appended ('Kansas BP (Bauman/Persson)').

    Returns (teams_df, results, unresolved_codes). results maps round name to a
    DataFrame of Aff, Neg (display names) and Win.
    """
    entries = defaultdict(dict)  # tournament -> code -> surnames
    for tournament in tournament_order:
        for f in sorted(glob.glob(os.path.join(data_dir, f'{tournament}_entries*.csv'))):
            e = pd.read_csv(f)
            for code, entry in zip(clean_teams(e['Code'], name_fixes), e['Entry']):
                if (surnames := _entry_surnames(entry)):
                    entries[tournament][code] = _apply_aliases(code, surnames)

    names = _round_names(data_dir, tournament_order)
    frames = {name: pd.read_csv(os.path.join(data_dir, f'{name}.csv')) for name in names}
    codes = pd.concat([clean_teams(df[side], name_fixes) for df in frames.values()
                       for side in ('Aff', 'Neg')]).dropna()
    schools = {_school(c) for c in codes if ' & ' not in c} - {''}
    abbreviations = _abbreviate_entry_names(codes, schools)
    # name_fixes map maverick codes ('Nick Loew') to a bare school, which gets initials below
    schools |= set((name_fixes or {}).values())

    def bare(code) -> bool:
        return (isinstance(code, str) and code in schools
                and not (' ' in code and _INITIALS.fullmatch(code.rpartition(' ')[2])))

    pairs_seen = defaultdict(set)  # (tournament, raw code) -> codes given to it in prelims
    rounds = {}
    for name in names:
        df = frames[name]
        tournament = name.partition('_')[0]
        out = pd.DataFrame(index=df.index)
        for side in ('Aff', 'Neg'):
            raw = clean_teams(df[side])
            out[side] = clean_teams(df[side], name_fixes).replace(abbreviations)
            points = next((c for c in df.columns if c.startswith(side) and 'Points' in c), None)
            speakers = [_speaker_names(p) for p in df[points]] if points else [None] * len(df)
            # A bare school name as the code (a round robin's 'Kansas', or a maverick mapped
            # by name_fixes) takes the speakers' initials. Rows without speakers (elims, byes)
            # are filled in below, once every prelim has been read.
            codes_out = []
            for r, c, sp in zip(raw, out[side], speakers):
                if bare(c) and sp:
                    c = f'{c} ' + ''.join(n[1:2].upper() for n in sp)
                    pairs_seen[(tournament, r)].add(c)
                codes_out.append(c)
            out[side] = codes_out
            out[f'{side}_Raw'] = raw
            out[f'{side}_Speakers'] = [_apply_aliases(c, s and [n[1:] for n in s])
                                       for c, s in zip(out[side], speakers)]
            out[f'{side}_Initials'] = [
                s and [INITIAL_ALIASES.get((_school(c), _normalize_surname(n[1:]), n[0].lower()), n[0].lower())
                       for n in s]
                for c, s in zip(out[side], speakers)]
        win = df['Win'].fillna('').astype(str).str.strip().str.upper()
        # A side with no team (a bye, or an entry deleted from Tabroom later) can't be rated
        win = win.where(out['Aff'].notna() & out['Neg'].notna(), 'NO OPPONENT')
        # Forfeits ("AFF FFT NEG BYE") name both sides but weren't debated, so they stay raw
        out['Win'] = win.map(lambda x: x if 'FFT' in x else 'Aff' if 'AFF' in x else ('Neg' if 'NEG' in x else x))
        # Paneled rounds report the ballot count in Win ("3-0 AFF"); one-judge rounds don't
        ballots = win.str.extract(r'(\d+)\s*-\s*(\d+)').astype('Int64')
        out['Ballots_Win'], out['Ballots_Lose'] = ballots[0], ballots[1]
        rounds[name] = out

    # A bare code left without speakers takes the one code its raw name had at that
    # tournament; with two partnerships under one maverick name it stays bare
    for name, out in rounds.items():
        tournament = name.partition('_')[0]
        for side in ('Aff', 'Neg'):
            out[side] = [next(iter(pairs_seen[(tournament, r)]))
                         if bare(c) and len(pairs_seen[(tournament, r)]) == 1 else c
                         for c, r in zip(out[side], out.pop(f'{side}_Raw'))]

    # Where each partnership appeared under each code / initials signature this season
    surnames_by_key = {}
    by_code = defaultdict(lambda: defaultdict(set))       # code -> key -> tournament indices
    by_signature = defaultdict(lambda: defaultdict(set))  # signature -> key -> tournament indices

    def observe(code, surnames, tournament):
        key = _partnership_key(surnames)
        surnames_by_key.setdefault(key, [_display_surname(n) for n in surnames])
        t_idx = tournament_order.index(tournament)
        by_code[code][key].add(t_idx)
        by_signature[_initials_signature(code)][key].add(t_idx)

    for tournament, code_map in entries.items():
        for code, surnames in code_map.items():
            observe(code, surnames, tournament)
    # Speaker names fill in where entries are missing; entries win when both exist, since
    # Tabroom speaker names can be shortened ("JSay" for Sayoto)
    for name, df in rounds.items():
        tournament = name.partition('_')[0]
        for side in ('Aff', 'Neg'):
            for code, surnames in zip(df[side], df[f'{side}_Speakers']):
                if isinstance(code, str) and surnames and code not in entries[tournament]:
                    observe(code, surnames, tournament)

    def nearest(candidates: dict, tournament: str) -> str | None:
        """The partnership seen closest in time under this code, if exactly one is."""
        t_idx = tournament_order.index(tournament)
        distance = {key: min(abs(i - t_idx) for i in idxs) for key, idxs in candidates.items()}
        if not distance:
            return None
        closest = min(distance.values())
        keys = [key for key, d in distance.items() if d == closest]
        return keys[0] if len(keys) == 1 else None

    unresolved = set()

    def resolve(code, surnames, tournament):
        if not isinstance(code, str):
            return None  # bye
        if code in entries[tournament]:
            return _partnership_key(entries[tournament][code])
        if surnames:
            return _partnership_key(surnames)
        key = nearest(by_code[code], tournament) or nearest(by_signature[_initials_signature(code)], tournament)
        if key:
            return key
        unresolved.add(code)
        return f'code:{code}'

    tournaments_by_code = defaultdict(lambda: defaultdict(set))  # key -> code -> tournaments
    initials_seen = defaultdict(lambda: (Counter(), Counter()))  # key -> a tally per debater
    for name, df in rounds.items():
        tournament = name.partition('_')[0]
        for side in ('Aff', 'Neg'):
            keys = [resolve(c, s, tournament) for c, s in zip(df[side], df[f'{side}_Speakers'])]
            for key, code, speakers, initials in zip(keys, df[side], df[f'{side}_Speakers'],
                                                     df[f'{side}_Initials']):
                if key:
                    tournaments_by_code[key][code].add(tournament_order.index(tournament))
                if key in surnames_by_key and speakers:
                    for i, initial in _match_speakers(surnames_by_key[key], speakers, initials):
                        initials_seen[key][i][initial] += 1
            df[f'{side}_Key'] = keys

    def first_initials(key) -> str:
        """'c & j', aligned with Debaters; blank where the points column never named them."""
        return ' & '.join(c.most_common(1)[0][0] if c else '' for c in initials_seen[key])

    # Display name: the initials ordering-group used at the most tournaments (ties: most
    # recent), shown in its alphabetically first ordering so names stay stable
    display = {}
    for key, codes in tournaments_by_code.items():
        groups = defaultdict(set)
        for code, idxs in codes.items():
            groups[_initials_signature(code)] |= idxs
        best = max(groups, key=lambda sig: (len(groups[sig]), max(groups[sig])))
        display[key] = min(code for code in codes if _initials_signature(code) == best)
    shared = Counter(display.values())
    for key, code in display.items():
        if shared[code] > 1:
            label = '/'.join(surnames_by_key[key]) if key in surnames_by_key else 'unidentified'
            display[key] = f'{code} ({label})'

    results = {}
    for name, df in rounds.items():
        results[name] = pd.DataFrame({
            'Aff': df['Aff_Key'].map(display),
            'Neg': df['Neg_Key'].map(display),
            'Win': df['Win'],
            'Ballots_Win': df['Ballots_Win'],
            'Ballots_Lose': df['Ballots_Lose'],
        })

    keys = sorted(display, key=display.get)
    teams = pd.DataFrame({
        'Team': [display[k] for k in keys],
        'Debaters': [' & '.join(surnames_by_key[k]) if k in surnames_by_key else '' for k in keys],
        'Initials': [first_initials(k) if k in surnames_by_key else '' for k in keys],
        'Mu': MU, 'Sigma': SIGMA,
        'Aff_Rounds': 0, 'Neg_Rounds': 0,
    })
    return teams, results, sorted(unresolved)


def _apply_round(
    teams: pd.DataFrame,
    rd: pd.DataFrame,
    env: TrueSkill,
    track_history: bool = False,
    round_name: str = '',
    split_ballots: bool = False,
) -> tuple[pd.DataFrame, list[dict]]:
    """
    Apply TrueSkill updates for one round.

    All match ratings are read from the BEFORE state so matches within a round
    don't affect each other. Updates are merged back after all rows are processed.

    With split_ballots, a paneled row is applied one judge at a time, each ballot
    building on the last, so a 3-0 moves further than a 2-1. A team debates once per
    round, so this still can't leak between rows. Round counts stay per round, not
    per ballot.
    """
    team_idx = teams.set_index('Team')
    out_aff, out_neg, history = [], [], []

    for row in rd.itertuples(index=False):
        aff_name, neg_name, win = row.Aff, row.Neg, row.Win

        if aff_name not in team_idx.index or neg_name not in team_idx.index:
            continue

        # Skip rows with no debated result, e.g. closeouts ("EMORY GS ADVANCES") and byes
        if win not in ('Aff', 'Neg'):
            continue

        a = team_idx.loc[aff_name]
        n = team_idx.loc[neg_name]

        new_aff = Rating(a['Mu'], a['Sigma'])
        new_neg = Rating(n['Mu'], n['Sigma'])

        for aff_won in _ballot_outcomes(row, split_ballots):
            if aff_won:
                new_aff, new_neg = rate_1vs1(new_aff, new_neg, env=env)
            else:
                new_neg, new_aff = rate_1vs1(new_neg, new_aff, env=env)

        out_aff.append({'Team': aff_name, 'New_Mu': new_aff.mu, 'New_Sigma': new_aff.sigma})
        out_neg.append({'Team': neg_name, 'New_Mu': new_neg.mu, 'New_Sigma': new_neg.sigma})

        if track_history:
            tournament, _, round_label = round_name.partition('_')
            history.append({
                'Round': round_name,
                'Tournament': tournament,
                'Round_Label': round_label,
                'Aff': aff_name,
                'Neg': neg_name,
                'Win': win,
                'Aff_Mu_Before': round(a['Mu'], 3),
                'Aff_Mu_After': round(new_aff.mu, 3),
                'Aff_Mu_Delta': round(new_aff.mu - a['Mu'], 3),
                'Neg_Mu_Before': round(n['Mu'], 3),
                'Neg_Mu_After': round(new_neg.mu, 3),
                'Neg_Mu_Delta': round(new_neg.mu - n['Mu'], 3),
            })

    # Apply all updates from the before-state (no intra-round dependency)
    t = teams.copy()

    if out_aff:
        aff_df = pd.DataFrame(out_aff).drop_duplicates(subset='Team', keep='last').set_index('Team')
        mask = t['Team'].isin(aff_df.index)
        t.loc[mask, 'Mu'] = t.loc[mask, 'Team'].map(aff_df['New_Mu'])
        t.loc[mask, 'Sigma'] = t.loc[mask, 'Team'].map(aff_df['New_Sigma'])
        t.loc[mask, 'Aff_Rounds'] += 1

    if out_neg:
        neg_df = pd.DataFrame(out_neg).drop_duplicates(subset='Team', keep='last').set_index('Team')
        mask = t['Team'].isin(neg_df.index)
        t.loc[mask, 'Mu'] = t.loc[mask, 'Team'].map(neg_df['New_Mu'])
        t.loc[mask, 'Sigma'] = t.loc[mask, 'Team'].map(neg_df['New_Sigma'])
        t.loc[mask, 'Neg_Rounds'] += 1

    return t, history


def _ballot_outcomes(row, split_ballots: bool) -> list[bool]:
    """The aff-won flags a decisive row contributes: one per judge when the panel split
    is known and split_ballots is on, otherwise a single flag for the round."""
    aff_won = row.Win == 'Aff'
    won, lost = getattr(row, 'Ballots_Win', None), getattr(row, 'Ballots_Lose', None)
    if not split_ballots or pd.isna(won) or pd.isna(lost):
        return [aff_won]
    return [aff_won] * int(won) + [not aff_won] * int(lost)


def round_matches(rd: pd.DataFrame, split_ballots: bool = False):
    """Yield (aff, neg, aff_won) for each decisive row of a round.

    With split_ballots, a paneled round yields one match per judge — a 2-1 aff is two
    aff wins and one neg win — so a unanimous decision moves ratings further than a
    split one without any hand-tuned weighting. Rounds with no ballot count (one judge,
    or an older export) yield a single match either way.
    """
    for row in rd.itertuples(index=False):
        if row.Win not in ('Aff', 'Neg') or not isinstance(row.Aff, str) or not isinstance(row.Neg, str):
            continue  # closeouts ("EMORY GS ADVANCES") and byes
        for aff_won in _ballot_outcomes(row, split_ballots):
            yield row.Aff, row.Neg, aff_won


def fit_through_time(
    results: dict[str, pd.DataFrame],
    gamma: float = GAMMA,
    mu: float = MU,
    sigma: float = SIGMA,
    beta: float = BETA,
    priors: dict[str, ttt.Gaussian] | None = None,
    split_ballots: bool = False,
    contributions: bool = False,
):
    """Fit TrueSkill Through Time over a season, one time step per tournament.

    Every rating is smoothed over all results, before and after, so it doesn't depend
    on round order and its uncertainty isn't shrunk by replaying results.

    The prior and noise parameters are arguments so evaluate.py can tune them; the
    pipeline always uses the module defaults. `priors` overrides the flat starting
    rating for named teams, e.g. with seed_priors from the previous season.

    Returns each team's rating as of the last tournament it attended. With
    `contributions`, also returns season_contributions' per-round impacts, performances and ratings.
    """
    tournaments = list(dict.fromkeys(name.partition('_')[0] for name in results))
    composition, outcomes, times, keys = [], [], [], []
    for name, rd in results.items():
        t_idx = tournaments.index(name.partition('_')[0])
        for aff, neg, aff_won in round_matches(rd, split_ballots):
            composition.append([[aff], [neg]])
            outcomes.append([1, 0] if aff_won else [0, 1])  # higher score wins
            times.append(t_idx)
            keys.append((name, aff, neg))

    players = {
        team: ttt.Player(ttt.Gaussian(prior.mu, prior.sigma), beta, gamma)
        for team, prior in (priors or {}).items()
    }
    history = ttt.History(composition, outcomes, times, players,
                          mu=mu, sigma=sigma, beta=beta, gamma=gamma)
    history.convergence(epsilon=TTT_EPSILON, iterations=TTT_ITERATIONS, verbose=False)
    fit = {team: curve[-1][1] for team, curve in history.learning_curves().items()}
    if not contributions:
        return fit
    return fit, season_contributions(history, keys, times)


def season_contributions(history: ttt.History, keys: list[tuple], times: list[int]):
    """Each round's effect on its teams' season ratings, and how good the result was.

    A team's fitted rating at its last tournament is its prior times the Gaussian
    message each of its rounds sent it (the forward filter of the converged fit,
    widened by gamma between tournaments). The posterior mean μ is therefore a weighted
    average of the prior mean and the messages' means m_i, with weights summing to 1.

    A message's mean is the round's performance: the rating the result alone points to.
    Its impact is how far μ would move without it, holding the rest of the fit fixed:
    w(m − μ)/(1 − w). That is negative exactly when the round played below μ, so a loss
    to a top team hurts even though it beat an unknown team's 25. Impacts don't sum to μ.

    Returns ({(round, aff, neg): (aff impact, neg impact)}, {team: prior mean},
    {key: (aff performance, neg performance)} with None for a round that sent no
    information, {key: (aff rating, neg rating)} after that round's tournament).

    That rating is the forward estimate: the prior and the team's rounds so far, the
    same weighted average stopped at that tournament. It ends at μ. (The smoothed TTT
    curve isn't used: with γ this small it is nearly flat across a season.)
    """
    order = ttt.sortperm(times)  # History's event order: by tournament, stable
    messages = {}  # team -> [(batch time, event key, likelihood)] in time order
    k = 0
    for batch in history.batches:
        for event in batch.events:
            key = keys[order[k]]
            k += 1
            for team in event.teams:
                item = team.items[0]
                messages.setdefault(item.name, []).append((batch.time, key, item.likelihood))

    impacts, starts, performances, forward = {}, {}, {}, {}
    for name, msgs in messages.items():
        player = history.agents[name].player
        mu0, precision = player.prior.mu, player.prior.sigma ** -2
        prior_weight, weights, last_time, mean = 1.0, [], msgs[0][0], mu0
        for time, key, lik in msgs:
            if time != last_time:  # forget between tournaments, as TTT's forward pass does
                precision = 1 / (1 / precision + (time - last_time) * player.gamma ** 2)
                last_time = time
            pi = lik.sigma ** -2 if math.isfinite(lik.sigma) else 0.0
            shrink = precision / (precision + pi)
            mean = shrink * mean + (1 - shrink) * lik.mu
            prior_weight *= shrink
            weights = [w * shrink for w in weights] + [pi / (precision + pi)]
            precision += pi
            forward[(time, name)] = (mean, precision ** -0.5)  # the last round at a tournament wins
        starts[name] = (mu0, player.prior.sigma)
        evidence = {}  # key -> [Σw, Σw·m]; split ballots send several messages per round
        for w, (_, key, lik) in zip(weights, msgs):
            if w:
                ev = evidence.setdefault(key, [0.0, 0.0])
                ev[0] += w
                ev[1] += w * lik.mu
        mu = prior_weight * mu0 + sum(m for _, m in evidence.values())
        for key, (w, wm) in evidence.items():
            impacts[(key, name)] = (wm - w * mu) / (1 - w)
            performances[(key, name)] = wm / w

    unique = dict.fromkeys(keys)
    def pair(d, default):
        return {key: (d.get((key, key[1]), default), d.get((key, key[2]), default)) for key in unique}
    rating = {}
    for name, msgs in messages.items():
        for time, key, _ in msgs:
            rating[(key, name)] = forward[(time, name)]
    return pair(impacts, 0.0), starts, pair(performances, None), pair(rating, None)


def _school(team: str) -> str:
    """'Kansas BP (Bauman/Persson)' -> 'Kansas'."""
    return re.sub(r'\s*\(.*\)$', '', team).rpartition(' ')[0]


def debater_keys(teams: pd.DataFrame) -> dict[str, list[str]]:
    """Team display name -> one id per debater. Ids come from identify_debaters, which
    keeps a person's id the same in every season; without it they are this season's keys."""
    if 'Debater_IDs' in teams:
        return {team: ids.split('|') for team, ids in zip(teams['Team'], teams['Debater_IDs']) if ids}
    return _season_keys(teams)


def _season_keys(teams: pd.DataFrame) -> dict[str, list[str]]:
    """Team display name -> one key per debater, 'Emory/t.wang'.

    Keyed by school and first initial as well as surname: across two seasons, surname
    alone merges eight different Smiths, and school and surname still merge teammates
    (Emory's C. and J. Yang). The few who also share an initial go in NAMESAKES once
    known; until then _ambiguous_debaters keeps them out of the cross-season ratings. A debater the points column never named has no initial
    ('Emory/wang'). Teams with no debater names are absent.

    A hybrid entry carries both schools ('Harvard/Massachusetts, Amherst AL'), which
    would give its debaters a key that matches nothing in any other season. Each of them
    is placed at whichever half of the pairing they debate for elsewhere this season; a
    debater who only ever appears in the hybrid keeps the compound school.
    """
    def person(name: str, initial: str) -> str:
        surname = _normalize_surname(name)
        return f'{initial}.{surname}' if initial else surname

    named = [(team, [person(n, i) for n, i in zip(debaters.split(' & '), initials.split(' & '))])
             for team, debaters, initials in zip(teams['Team'], teams['Debaters'], teams['Initials'])
             if debaters]
    solo = {(_school(team), p) for team, people in named for p in people if '/' not in _school(team)}

    def key(school: str, p: str) -> str:
        if '/' in school:
            halves = [h for h in school.split('/') if (h, p) in solo]
            if len(halves) == 1:
                school = halves[0]
        return f'{school}/{p}'

    keys = {team: [key(_school(team), p) for p in people] for team, people in named}
    for team_keys in keys.values():
        for i, k in enumerate(team_keys):
            partner = team_keys[1 - i].rpartition('/')[2].rpartition('.')[2]
            team_keys[i] = NAMESAKES.get(k, {}).get(partner, k)
    return keys


def identify_debaters(season: str, load, cache: dict | None = None) -> tuple[pd.DataFrame, dict]:
    """A season's (teams, results) with a Debater_IDs column: one id per debater, joined
    by '|' in Debaters order, the same in every season that person appears in.

    An id is the debater's key in their first season. Seasons are walked oldest first
    along prior_season, so a key seen before is the same person, with two corrections:
    `transfers` moves an id to the debater's new school, and a hybrid debater who never
    debates for one school alone this season is placed at the half they were last seen at.
    A newcomer whose key was someone else's before they transferred gets '#season' appended.
    """
    cache = {} if cache is None else cache
    if season not in cache:
        cfg = SEASONS[season]
        prior = cfg.get('prior_season')
        known = {}  # key -> id, for everyone seen in an earlier season
        if prior:
            identify_debaters(prior, load, cache)
            known = dict(cache[prior][2])
        for old_key, school in cfg.get('transfers', {}).items():
            if old_key in known:
                known[f"{school}/{old_key.rpartition('/')[2]}"] = known.pop(old_key)

        teams, results = load(season)
        teams = teams.copy()
        taken = set(known.values())

        def debater_id(key: str) -> str:
            school, _, person = key.rpartition('/')
            if key not in known and '/' in school:
                halves = [f'{h}/{person}' for h in school.split('/') if f'{h}/{person}' in known]
                if len(halves) == 1:
                    return known[halves[0]]
            if key not in known:
                known[key] = f'{key}#{season}' if key in taken else key
            return known[key]

        ids = {team: '|'.join(debater_id(k) for k in keys) for team, keys in _season_keys(teams).items()}
        teams['Debater_IDs'] = teams['Team'].map(ids).fillna('')
        cache[season] = (teams, results, known)
    return cache[season][:2]


def _ambiguous_debaters(keys: dict[str, list[str]], results: dict[str, pd.DataFrame]) -> set[str]:
    """Keys that competed on two teams at the same tournament, so they are really two
    people who share a school, a surname and a first initial (none at present: the known
    pair is in NAMESAKES). Nobody debates twice
    in one tournament, but changing partners between tournaments is ordinary."""
    ambiguous = set()
    for name, rd in results.items():
        teams_by_key = defaultdict(set)
        for row in rd.itertuples(index=False):
            for team in (row.Aff, row.Neg):
                for key in keys.get(team, ()):
                    teams_by_key[key].add(team)
        ambiguous |= {key for key, teams in teams_by_key.items() if len(teams) > 1}
    return ambiguous


def fit_debaters(
    teams: pd.DataFrame,
    results: dict[str, pd.DataFrame],
    gamma: float = DEBATER_GAMMA,
    split_ballots: bool = False,
    priors: dict[str, ttt.Gaussian] | None = None,
) -> dict[str, ttt.Gaussian]:
    """Rate individual debaters over a season, so their skill can be carried into the
    next one even though their partnership won't survive it.

    Same TTT fit as fit_through_time, but each side is a two-player team, so the model
    splits the credit between partners. Matches where either side's debaters are unknown
    (labor's 12 code-only teams) are left out, as are debaters flagged ambiguous.

    `priors` (from carry_debaters) starts a debater where the previous season left them,
    so ratings chain along energy -> labor -> arms rather than restarting each year.
    """
    keys = debater_keys(teams)
    ambiguous = _ambiguous_debaters(keys, results)

    tournaments = list(dict.fromkeys(name.partition('_')[0] for name in results))
    composition, outcomes, times = [], [], []
    for name, rd in results.items():
        t_idx = tournaments.index(name.partition('_')[0])
        for aff, neg, aff_won in round_matches(rd, split_ballots):
            if aff in keys and neg in keys:
                composition.append([keys[aff], keys[neg]])
                outcomes.append([1, 0] if aff_won else [0, 1])
                times.append(t_idx)

    if not composition:
        return {}
    players = {
        debater: ttt.Player(ttt.Gaussian(p.mu, p.sigma), DEBATER_BETA, gamma)
        for debater, p in (priors or {}).items()
    }
    history = ttt.History(
        composition, outcomes, times, players,
        mu=DEBATER_MU, sigma=DEBATER_SIGMA, beta=DEBATER_BETA, gamma=gamma,
    )
    history.convergence(epsilon=TTT_EPSILON, iterations=TTT_ITERATIONS, verbose=False)
    return {
        debater: curve[-1][1]
        for debater, curve in history.learning_curves().items()
        if debater not in ambiguous
    }


def carry_debaters(
    debater_fit: dict[str, ttt.Gaussian],
    experience: dict[str, int],
    inflation: float = DEBATER_INFLATION,
) -> dict[str, ttt.Gaussian]:
    """Widen a season's debater ratings, and add a year's growth, so they can prime the
    next season's fit."""
    return {
        debater: ttt.Gaussian(r.mu + debater_growth(experience.get(debater, 1)),
                              math.sqrt(r.sigma ** 2 + inflation ** 2))
        for debater, r in debater_fit.items()
    }


def season_debaters(season: str, load, cache: dict | None = None) -> dict[str, ttt.Gaussian]:
    """Debater ratings for a season, chained back through its prior_season.

    `load(season)` returns that season's (teams, results); run.py and evaluate.py each
    pass their own, so the recursion lives in one place. energy -> labor -> arms carries
    a debater's history the whole way rather than restarting each year.
    """
    cache = {} if cache is None else cache
    if season not in cache:
        prior = SEASONS[season].get('prior_season')
        priors = None
        if prior:
            priors = carry_debaters(carried_debaters(prior, load, cache),
                                    debater_experience(prior, load, cache))
        cache[season] = fit_debaters(*load(season), priors=priors)
    return cache[season]


def carried_debaters(season: str, load, cache: dict | None = None) -> dict[str, ttt.Gaussian]:
    """Debaters available to seed the season after `season`: everyone rated in it, plus
    anyone rated in the last DEBATER_MAX_GAP seasons who is missing from it. A missing
    debater keeps their rating, widened by DEBATER_INFLATION per season missed, so a
    transfer or a year out of the data doesn't restart them at the flat prior."""
    cache = {} if cache is None else cache
    key, gap_key = ('carried', season), ('gap', season)
    if key not in cache:
        fit = season_debaters(season, load, cache)
        out, gaps = dict(fit), {}
        prior = SEASONS[season].get('prior_season')
        if prior:
            before = carried_debaters(prior, load, cache)
            before_gaps = cache[('gap', prior)]
            for debater, r in before.items():
                gap = before_gaps.get(debater, 0) + 1
                if debater in fit or gap > DEBATER_MAX_GAP:
                    continue
                out[debater] = ttt.Gaussian(r.mu, math.sqrt(r.sigma ** 2 + DEBATER_INFLATION ** 2))
                gaps[debater] = gap
        cache[key], cache[gap_key] = out, gaps
    return cache[key]


def debater_experience(season: str, load, cache: dict | None = None) -> dict[str, int]:
    """Debater -> how many consecutive seasons, ending with this one, they were rated in.
    The data starts in 2020-21, so this counts seasons seen, not years debated."""
    cache = {} if cache is None else cache
    key = ('experience', season)
    if key not in cache:
        prior = SEASONS[season].get('prior_season')
        before = debater_experience(prior, load, cache) if prior else {}
        cache[key] = {d: before.get(d, 0) + 1 for d in season_debaters(season, load, cache)}
    return cache[key]


def seed_priors(
    teams: pd.DataFrame,
    debater_fit: dict[str, ttt.Gaussian],
    experience: dict[str, int],
    inflation: float = PRIOR_INFLATION,
) -> dict[str, ttt.Gaussian]:
    """Team display name -> starting rating, built from last season's debater ratings.

    A partnership's skill is its debaters' sum, so the means add and the variances add.
    Each returning debater gets a year's growth (debater_growth, by `experience` from
    debater_experience).
    A debater who didn't compete last season contributes the default half-team prior, so
    a returning debater with a novice partner still starts above a wholly unknown team.
    Teams with no rated debater at all are left out and keep the flat prior.
    """
    priors = {}
    for team, keys in debater_keys(teams).items():
        if not any(key in debater_fit for key in keys):
            continue
        rated = [debater_fit.get(key) for key in keys]
        mu = sum(r.mu + debater_growth(experience.get(key, 1)) if r else DEBATER_MU
                 for key, r in zip(keys, rated))
        variance = sum(r.sigma ** 2 if r else DEBATER_SIGMA ** 2 for r in rated)
        priors[team] = ttt.Gaussian(mu, math.sqrt(variance + inflation ** 2))
    return priors


def run_pipeline(
    teams: pd.DataFrame,
    results: dict[str, pd.DataFrame],
    env: TrueSkill = None,
    priors: dict[str, ttt.Gaussian] | None = None,
    split_ballots: bool = SPLIT_BALLOTS,
) -> tuple[pd.DataFrame, pd.DataFrame]:
    """
    Rate a season.

    Leaderboard Mu/Sigma: TrueSkill Through Time over the whole season.
    Match history: the fitted rating before and after each tournament, each round's
    performance, and its impact on the season rating (season_contributions), every
    round judged against its opponent's whole-season rating. Round
    counts still come from one forward chronological TrueSkill pass.

    `priors` (from seed_priors) starts named teams above or below the flat 25, so a
    returning partnership isn't treated as unknown. A seeded team's first "Before" in
    the history is its seed.

    Returns (teams_df, match_history_df).
    """
    env = env or TrueSkill(mu=MU, sigma=SIGMA, beta=BETA, tau=GAMMA, draw_probability=0)

    if priors:
        seed_mu = teams['Team'].map({t: p.mu for t, p in priors.items()})
        seed_sigma = teams['Team'].map({t: p.sigma for t, p in priors.items()})
        teams['Mu'] = seed_mu.fillna(teams['Mu'])
        teams['Sigma'] = seed_sigma.fillna(teams['Sigma'])

    all_history = []
    for name in results:
        teams, history = _apply_round(teams, results[name], env, track_history=True,
                                      round_name=name, split_ballots=split_ballots)
        all_history.extend(history)

    fit, (impacts, starts, performance, rating) = fit_through_time(
        results, priors=priors, split_ballots=split_ballots, contributions=True)
    # Before/After: the team's fitted rating going into and out of each tournament, so
    # the last After is the leaderboard μ. Delta: the round's impact on that rating.
    state = {}  # team -> (tournament, before, after)
    for row in all_history:
        key = (row['Round'], row['Aff'], row['Neg'])
        for i, side in enumerate(('Aff', 'Neg')):
            team = row[side]
            prev = state.get(team)
            if prev is None:
                before = starts[team]
            elif prev[0] != row['Tournament']:
                before = prev[2]
            else:
                before = prev[1]
            after = rating[key][i] if rating.get(key, (None, None))[i] is not None else before
            state[team] = (row['Tournament'], before, after)
            row[f'{side}_Mu_Before'] = round(before[0], 3)
            row[f'{side}_Mu_After'] = round(after[0], 3)
            row[f'{side}_Sigma_Before'] = round(before[1], 3)
            row[f'{side}_Sigma_After'] = round(after[1], 3)
            row[f'{side}_Mu_Delta'] = round(impacts[key][i], 3)
            perf = performance[key][i]
            row[f'{side}_Perf'] = round(perf, 3) if perf is not None else None
    teams['Mu'] = teams['Team'].map(lambda t: fit[t].mu if t in fit else MU)
    teams['Sigma'] = teams['Team'].map(lambda t: fit[t].sigma if t in fit else SIGMA)
    teams['Conservative'] = teams['Mu'] - 3 * teams['Sigma']
    round_cols = ['Mu', 'Sigma', 'Conservative']
    teams[round_cols] = teams[round_cols].round(3)
    teams = teams[(teams['Aff_Rounds'] > 0) | (teams['Neg_Rounds'] > 0)]

    # Flag teams that competed in fewer than MIN_TOURNAMENTS tournaments
    # (relaxed early in a season, before that many tournaments exist)
    history_df = pd.DataFrame(all_history)
    if history_df.empty:
        teams['Tournaments'] = 0
        teams['Ranked'] = True
    else:
        aff_tours = history_df[['Aff', 'Tournament']].rename(columns={'Aff': 'Team'})
        neg_tours = history_df[['Neg', 'Tournament']].rename(columns={'Neg': 'Team'})
        team_tour_counts = (
            pd.concat([aff_tours, neg_tours])
            .drop_duplicates()
            .groupby('Team')['Tournament']
            .nunique()
        )
        min_tournaments = min(MIN_TOURNAMENTS, history_df['Tournament'].nunique())
        teams['Tournaments'] = teams['Team'].map(team_tour_counts).fillna(0).astype(int)
        teams['Ranked'] = teams['Tournaments'] >= min_tournaments

    teams = teams.sort_values('Mu', ascending=False).reset_index(drop=True)

    return teams, pd.DataFrame(all_history)
