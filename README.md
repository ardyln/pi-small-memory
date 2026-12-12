# pi-small-memory

A setup that lets a 3B model with a 32K memory do long tasks in the [Pi](https://pi.dev) agent, all on one 6 GB graphics card.

The idea: a small model does not need a huge memory if the tools around it decide what stays in it. Each part here does one job.

| Part | Job | Whose |
|---|---|---|
| Nanbeige 4.3 3B, 32K, 8-bit KV cache | thinks and uses the tools, fully on the card | [Nanbeige](https://huggingface.co/Nanbeige) |
| [pi-tuck](https://github.com/galyavin/pi-tuck) | shortens the conversation in a moment, without asking the model | MIT, installed separately |
| `save-notes.ts` | at 72 % full (throttled), asks the model to write down its progress; after a cut, shows a short tail of the notes plus a factual log of non-read MCP actions; nudges after repeated lookup/fetch loops (`searchNudgeAt`, `shortSearchNudgeAt`) | here |
| `short-output.ts` | long files and command output arrive shortened; a tool search adds three tools at most; clears narrowing filters on `GetLiveContext` (`stripLiveContextFilters`) | here |
| `find-text` | finds passages in your own books and texts by meaning, on the processor, using [qmd](https://github.com/tobi/qmd) | script here, qmd MIT |
| [pi-hermes-memory](https://github.com/chandra447/pi-hermes-memory) | lets the model save recipes of work that succeeded | MIT, installed separately |
| `recall-notes.ts` + `find-notes` | searches your own Markdown notes (and per-bullet `MEMORY.md` summaries without filenames) by meaning with per-note diversity (`--per-note 1`, `minScore` `0.42`, `minLength` `22`), plus compact `user-*` standing rule summaries; off by default | here |
| `recall-recipes.ts` + `find-recipes` | searches saved recipes by meaning (`minLength` `25`) and puts the closest match in front of the model, marked proven or unproven; off by default | here |
| `propose-notes.ts` | lets the model propose new notes or updates via `propose_note` into a separate inbox for the user to approve (rejects secrets and tool-error claims); off by default | here |
| `read-only.ts` | folders the model may read but never change | here |
| `safety-gate.ts` | blocks risky MCP calls (heaters, boilers, climate, HA restarts) and credential-file reads under the tools; off by default | here |
| `hide-tools.ts` | keeps that add-on's other tools out of the prompt | here |

Every extension can be adjusted or switched off with a small JSON file in pi's agent folder; the settings are at the top of each file.

## Does it work?

Early results from one machine and one model, with one run per setup, so treat them as a direction and not as proof.

**A long task in a real home** (look around and change a few devices, put them back, analyse three days of sensor data, research on the web, write an essay with sources), scored by a script:

| | 45K memory, pi's own shortening | this setup, 32K |
|---|---|---|
| Points on the shared tasks | 20 of 24 | 19 of 24 |
| Questions about two whole books | not asked | 4 of 5 |
| Time | 57 min | 32 min |

The second prompt was longer, so the two are not strictly like with like. What still went wrong: it commanded a fan without naming it, paired two sensors' readings by row and not by time, and used too few web sources.

**Search by meaning:** the right passage was among the first three for 9 of 10 questions over two books (875 passages), at about 1.5 seconds a search on a laptop processor.

**Recipes: saving works; recall by meaning and proven/unproven tracking are now built.** After solving a task the model wrote a clear, correct recipe in about two minutes. In three new sessions it saw the recipe's name and description and never opened it. The new question was also too easy to show a benefit: it was right 3 of 3 times with the recipe available and 3 of 3 without. `recall-recipes.ts` + `find-recipes` now search saved `SKILL.md` recipes by meaning and put the single closest match in front of the model (cosine threshold `0.40`; measured `0.45`–`0.69` on related sensor tasks vs `0.12`–`0.26` on unrelated prompts with `embeddinggemma`). New or edited recipes are marked `unproven`, and only become `proven` for that exact file hash after a real check in a later session (`/recipe-prove` or `find-recipes --prove`). Measuring its benefit on harder tasks comes next.

**Your own notes: they only help when put in front of the model.** With access to the notes and an instruction to search them, the model was asked a safety question that one of them answers with a clear rule. It did not look and gave the opposite advice. With `recall-notes.ts` it quoted the rule and answered correctly. The search takes about 1.7 seconds per message. One trap: when the passages came with file names, the model went looking for those files until its time was up, so they are now shown without names.

**Speed** on a 6 GB laptop card: about 31 tokens a second with 5K in memory, 15 with 27K. Ollama and llama.cpp's own server were equally fast (30.9 and 30.5 at 5K), because this version of Ollama starts the same llama.cpp server.

## Set up

Measured with Pi 1.5.0 and since then running on Pi 1.9.1, with Ollama 0.40.21 and Node.js 24 on Linux.

**1. The model.** The Ollama service needs `OLLAMA_FLASH_ATTENTION=1` and `OLLAMA_KV_CACHE_TYPE=q8_0`. Then, with [config/Modelfile](config/Modelfile):

```sh
ollama create nanbeige-32k -f config/Modelfile
```

`num_batch 512` and `num_gpu 99` matter: without them only 74 % of the model fitted on the 6 GB card. Check with `ollama ps` that it says `100% GPU`.

**2. Pi.**

```sh
pi install npm:pi-tuck@1.16.5
pi install npm:pi-hermes-memory@0.11.0
pi install git:github.com/ardyln/pi-small-memory
cp config/hermes-memory-config.json ~/.pi/agent/
```

Add the model to `~/.pi/agent/models.json` ([example](config/models.json)), merge [config/settings.json](config/settings.json) into your settings, and add [config/APPEND_SYSTEM.md](config/APPEND_SYSTEM.md) to yours.

**3. Search by meaning** (optional).

```sh
H=~/.local/share/find-text
mkdir -p $H/library $H/config/qmd $H/cache
npm install --prefix $H/qmd @tobilu/qmd@2.9.0
cp bin/pieces.py $H/
sed "s|LIBRARY|$H/library|" config/qmd-index.yml > $H/config/qmd/index.yml
cp bin/find-text ~/.local/bin/
find-text --add some-book.txt
```

The first `--add` downloads a 300M embedding model. Passages are cut to about 2,000 characters because qmd returns only the best passage of each file.

**4. Your own notes** (optional, needs step 3 and [bubblewrap](https://github.com/containers/bubblewrap)). For a folder of Markdown notes, here `~/notes`:

```sh
mkdir -p -m 700 $H/notes
echo ~/notes > $H/notes-folder
cp bin/notes.py $H/
printf '  notes:\n    path: %s\n    pattern: "**/*.md"\n' $H/notes >> $H/config/qmd/index.yml
cp bin/find-notes ~/.local/bin/
echo '{ "enabled": true, "paths": ["~/notes"] }' > ~/.pi/agent/read-only.json
echo '{ "enabled": true }' > ~/.pi/agent/recall-notes.json
find-notes "a question in your own words"
```

The search works on copies, and changed notes are picked up by themselves. Only passages meeting `minScore` (default `0.42`; set `"minScore": 0` to disable filtering or `"enabled": false` to turn recall off in `~/.pi/agent/recall-notes.json`) are injected. `read-only.ts` refuses the write and edit tools in that folder and runs every bash command with the folder mounted read-only. It does not stop the model from repeating what it has read, for example in a web search; against that there is only an instruction. So keep passwords and keys out of the notes.

If you want the model to suggest additions without touching your real notes, enable `propose-notes.ts` (`echo '{ "enabled": true, "inboxDir": "~/.pi/agent/proposed-notes", "notesDir": "~/notes" }' > ~/.pi/agent/propose-notes.json`). The model gets `propose_note`, which writes only into `inboxDir` (and rejects obvious secrets/tokens as well as tool-error or test-harness refusal claims; set `"rejectToolErrors": false` to disable the tool-error check) while `read-only.ts` keeps `notesDir` read-only. Review pending items with `/proposals` and `/proposal-show <id>`, accept into `notesDir` with `/proposal-accept <id>` (appending updates rather than overwriting), or discard with `/proposal-reject <id>`. Set `"enabled": false` in `~/.pi/agent/propose-notes.json` to turn it off.

**5. Saved recipes** (optional, needs step 3 and [bubblewrap](https://github.com/containers/bubblewrap)). Indexes `pi-hermes-memory` recipes (`SKILL.md`) and injects the single closest match when similar enough:

```sh
mkdir -p -m 700 $H/recipes ~/.pi/agent/recipe-status
cp bin/recipes.py $H/
# Add under collections: (before models:) in $H/config/qmd/index.yml:
#   recipes:
#     path: ~/.local/share/find-text/recipes
#     pattern: "**/*.md"
cp bin/find-recipes ~/.local/bin/
echo '{ "enabled": true }' > ~/.pi/agent/recall-recipes.json
```

Add `~/.pi/agent/recipe-status` to `paths` in `~/.pi/agent/read-only.json` so bash commands cannot write to it, while `recall-recipes.ts` blocks `write` and `edit` there. During multi-step tasks, `recall-recipes.ts` also checks each completed step (`"midRun": false` in `~/.pi/agent/recall-recipes.json` turns that off), caps repeated recalls per recipe (`"maxShowsPerSlug": 2`, `"minTurnsBetweenSameSlug": 8`; set `0` to disable either cap), and only shows a recipe once until compaction. New or edited recipes are marked `unproven`. After checking a recalled recipe in a later session, mark it proven with `/recipe-prove` (or `find-recipes --prove <name>`), reset it with `/recipe-unprove`, or list them with `/recipes`. Any change to `SKILL.md` resets its status to `unproven` automatically, and the model cannot prove a recipe in the same session that created or edited it. To turn recipe recall off, set `"enabled": false` in `~/.pi/agent/recall-recipes.json`.

## What I learned

- **Pi's count of tokens can be too low.** It assumes four characters a token; this model uses about three. Leave more room than the settings suggest.
- **Shortening by the model itself is expensive here.** With too much kept after each cut, one run spent almost half its time summarising. Cutting without the model takes a fraction of a second.
- **pi-tuck cuts during a run without pi's `session_compact` event.** An extension that waits for that event misses those cuts, so `save-notes.ts` looks in the session itself.
- **Ask for notes early.** At 65 % there is still room to write them.
- **Let facts decide what succeeded,** not the model's opinion. [One study](https://arxiv.org/abs/2606.15017) found that on shopping tasks more than half of the memories an AI judge had marked as successes came from runs that had failed.

## Licence

GPL-3.0-or-later for the files here. The other parts keep their own licences and are not included.
