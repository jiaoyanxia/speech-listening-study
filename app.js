"use strict";

const state = {
  participantId: "",
  materials: [],
  practice: [],
  optionalPractice: [],
  main: [],
  queue: [],
  phase: "practice",
  trialIndex: 0,
  results: [],
  startedAt: null,
  trialStartedAt: null,
  audioContext: null,
  currentSources: [],
  usedMaskerOffsets: {},
  lastPlayback: null,
  optionalPracticeUsed: false,
  consentedAt: null,
  pretest: {},
};

const $ = (id) => document.getElementById(id);
const screens = [...document.querySelectorAll(".screen")];
const keywordInputs = [...document.querySelectorAll(".keyword-input")];

function showScreen(name) {
  screens.forEach((screen) => { screen.hidden = screen.id !== `screen-${name}`; });
  const heading = document.querySelector(`#screen-${name} h1`);
  if (heading) {
    heading.setAttribute("tabindex", "-1");
    heading.focus();
  } else {
    $("app").focus();
  }
}

function selectedValue(form, name) {
  const field = new FormData(form).get(name);
  return field == null ? "" : String(field);
}

function parseCsv(text) {
  const rows = [];
  let row = [], value = "", quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i], next = text[i + 1];
    if (char === '"' && quoted && next === '"') { value += '"'; i += 1; }
    else if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) { row.push(value); value = ""; }
    else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && next === "\n") i += 1;
      row.push(value); value = "";
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      row = [];
    } else value += char;
  }
  if (value || row.length) { row.push(value); rows.push(row); }
  const headers = rows.shift().map((header) => header.trim());
  return rows.map((cells) => Object.fromEntries(headers.map((header, i) => [header, (cells[i] || "").trim()])));
}

function shuffle(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function assignMaskers(items) {
  const flexible = items.filter((item) => !item.forced_masker);
  const conditions = shuffle(flexible.map((_, index) => index % 2 === 0 ? "SSN" : "CompetingSpeech"));
  let conditionIndex = 0;
  return shuffle(items).map((item) => ({
    ...item,
    assigned_masker: item.forced_masker || conditions[conditionIndex++],
  }));
}

function maskerSettings(trial) {
  if (trial.assigned_masker === "SSN") {
    return { condition: "SSN", path: trial.ssn_audio, snrDb: Number(trial.ssn_snr_db) };
  }
  return { condition: "CompetingSpeech", path: trial.competing_speech_audio, snrDb: Number(trial.competing_speech_snr_db) };
}

async function loadMaterials() {
  const response = await fetch("materials.csv", { cache: "no-store" });
  if (!response.ok) throw new Error(`materials.csv returned ${response.status}`);
  const materials = parseCsv(await response.text());
  const required = ["id", "phase", "target_gender", "masker_gender", "sentence", "keyword_1", "keyword_2", "keyword_3", "keyword_4", "keyword_5", "sentence_audio", "ssn_audio", "ssn_snr_db", "competing_speech_audio", "competing_speech_snr_db", "forced_masker"];
  if (!materials.length || required.some((key) => !(key in materials[0]))) throw new Error("materials.csv is empty or is missing a required column.");
  state.materials = materials;
  state.practice = materials.filter((item) => item.phase.toLowerCase() === "practice").map((item) => ({ ...item, assigned_masker: item.forced_masker }));
  state.optionalPractice = materials.filter((item) => item.phase.toLowerCase() === "optional_practice").map((item) => ({ ...item, assigned_masker: item.forced_masker }));
  state.main = assignMaskers(materials.filter((item) => item.phase.toLowerCase() === "main"));
  if (!state.practice.length || !state.main.length) throw new Error("Add at least one practice row and one main row to materials.csv.");
}

function getAudioContext() {
  if (!state.audioContext) state.audioContext = new (window.AudioContext || window.webkitAudioContext)();
  return state.audioContext;
}

async function fetchAudio(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`Audio file not found: ${path}`);
  return getAudioContext().decodeAudioData(await response.arrayBuffer());
}

function rms(buffer) {
  let sum = 0, samples = 0;
  for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < data.length; i += 1) { sum += data[i] * data[i]; samples += 1; }
  }
  return Math.sqrt(sum / Math.max(samples, 1));
}

function activeSpeechRms(buffer) {
  const sampleRate = buffer.sampleRate;
  const frameSize = Math.max(1, Math.round(sampleRate * 0.01));
  let maximum = 0;
  for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < data.length; i += 1) maximum = Math.max(maximum, Math.abs(data[i]));
  }

  // Locate the first and last 10 ms frames containing speech. The relative
  // threshold removes file padding without treating natural pauses as silence.
  const threshold = Math.max(maximum * 0.01, 0.0001);
  const totalFrames = Math.ceil(buffer.length / frameSize);
  let firstActiveFrame = 0;
  let lastActiveFrame = totalFrames - 1;
  let foundFirst = false;

  for (let frame = 0; frame < totalFrames; frame += 1) {
    const start = frame * frameSize;
    const end = Math.min(start + frameSize, buffer.length);
    let framePeak = 0;
    for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
      const data = buffer.getChannelData(channel);
      for (let i = start; i < end; i += 1) framePeak = Math.max(framePeak, Math.abs(data[i]));
    }
    if (framePeak >= threshold) {
      if (!foundFirst) {
        firstActiveFrame = frame;
        foundFirst = true;
      }
      lastActiveFrame = frame;
    }
  }

  if (!foundFirst) return rms(buffer);
  const startSample = firstActiveFrame * frameSize;
  const endSample = Math.min((lastActiveFrame + 1) * frameSize, buffer.length);
  return rmsRange(buffer, startSample, endSample);
}

function rmsRange(buffer, startSample, endSample) {
  let sum = 0, samples = 0;
  const start = Math.max(0, Math.floor(startSample));
  const end = Math.min(buffer.length, Math.ceil(endSample));
  for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
    const data = buffer.getChannelData(channel);
    for (let i = start; i < end; i += 1) { sum += data[i] * data[i]; samples += 1; }
  }
  return Math.sqrt(sum / Math.max(samples, 1));
}

function segmentRms(buffer, offsetSeconds, durationSeconds) {
  const startSample = offsetSeconds * buffer.sampleRate;
  const endSample = (offsetSeconds + durationSeconds) * buffer.sampleRate;
  return rmsRange(buffer, startSample, endSample);
}

function peak(buffer) {
  let maximum = 0;
  for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < data.length; i += 1) maximum = Math.max(maximum, Math.abs(data[i]));
  }
  return maximum;
}

async function playMixedAudio(trial) {
  const ctx = getAudioContext();
  await ctx.resume();
  const masker = maskerSettings(trial);
  const [sentenceBuffer, maskerBuffer] = await Promise.all([fetchAudio(trial.sentence_audio), fetchAudio(masker.path)]);
  const sentenceSource = ctx.createBufferSource(), maskerSource = ctx.createBufferSource();
  const sentenceGain = ctx.createGain(), maskerGain = ctx.createGain();
  sentenceSource.buffer = sentenceBuffer;
  maskerSource.buffer = maskerBuffer;
  const isCompetingSpeech = masker.condition === "CompetingSpeech";
  const targetOnset = isCompetingSpeech ? 0 : 0.5;
  const maskerOnset = isCompetingSpeech ? 0.5 : 0;
  const segmentDuration = isCompetingSpeech ? sentenceBuffer.duration : sentenceBuffer.duration + 1;
  if (maskerBuffer.duration < segmentDuration) throw new Error(`${masker.path} must be at least ${segmentDuration.toFixed(1)} seconds long`);
  const maximumOffset = maskerBuffer.duration - segmentDuration;
  const previousOffsets = state.usedMaskerOffsets[masker.path] || [];
  let maskerOffset = Math.random() * maximumOffset;
  for (let attempt = 0; attempt < 20 && previousOffsets.some((offset) => Math.abs(offset - maskerOffset) < segmentDuration); attempt += 1) {
    maskerOffset = Math.random() * maximumOffset;
  }
  previousOffsets.push(maskerOffset);
  state.usedMaskerOffsets[masker.path] = previousOffsets;

  const speechRms = Math.max(activeSpeechRms(sentenceBuffer), 0.000001);
  const noiseRms = Math.max(segmentRms(maskerBuffer, maskerOffset, segmentDuration), 0.000001);
  const snrDb = masker.snrDb;
  if (!Number.isFinite(snrDb)) throw new Error(`Invalid SNR for ${masker.condition}`);
  const relativeMaskerGain = (speechRms / noiseRms) / Math.pow(10, snrDb / 20);
  const combinedPeak = peak(sentenceBuffer) + peak(maskerBuffer) * relativeMaskerGain;
  const safeMasterGain = Math.min(1, 0.9 / Math.max(combinedPeak, 0.000001));
  sentenceGain.gain.value = safeMasterGain;
  maskerGain.gain.value = safeMasterGain * relativeMaskerGain;
  sentenceSource.connect(sentenceGain).connect(ctx.destination);
  maskerSource.connect(maskerGain).connect(ctx.destination);
  const startAt = ctx.currentTime + 0.08;
  state.lastPlayback = {
    masker_offset_seconds: maskerOffset,
    masker_segment_seconds: segmentDuration,
    masker_onset_seconds: maskerOnset,
    target_onset_seconds: targetOnset,
  };
  maskerSource.start(startAt + maskerOnset, maskerOffset, segmentDuration);
  sentenceSource.start(startAt + targetOnset);
  state.currentSources = [sentenceSource, maskerSource];
  await new Promise((resolve) => {
    maskerSource.onended = () => {
      state.currentSources = [];
      resolve();
    };
  });
}

function playSetupSound() {
  const ctx = getAudioContext();
  ctx.resume();
  const oscillator = ctx.createOscillator(), gain = ctx.createGain();
  oscillator.type = "sine"; oscillator.frequency.value = 440; gain.gain.value = 0.08;
  oscillator.connect(gain).connect(ctx.destination);
  oscillator.start(); oscillator.stop(ctx.currentTime + 1.2);
}

function updateProgress() {
  const total = state.practice.length + state.main.length + (state.optionalPracticeUsed ? state.optionalPractice.length : 0);
  const completed = state.results.length;
  $("progressText").textContent = completed ? `${completed} of ${total} trials complete` : "";
  $("progressBar").style.width = `${total ? (completed / total) * 100 : 0}%`;
}

function currentTrial() { return state.queue[state.trialIndex]; }

function renderTrial() {
  const trial = currentTrial();
  if (!trial) {
    finishExperiment();
    return;
  }
  const label = state.phase === "main" ? "Main study" : state.phase === "optional_practice" ? "Additional practice" : "Practice";
  $("phaseLabel").textContent = label;
  $("trialCount").textContent = `${state.trialIndex + 1} of ${state.queue.length}`;
  const targetVoice = trial.target_gender === "female" ? "female" : "male";
  $("trialHeading").textContent = trial.assigned_masker === "CompetingSpeech" ? `Focus on the ${targetVoice} speaker` : `Listen to the ${targetVoice} speaker`;
  $("trialStatus").textContent = trial.assigned_masker === "CompetingSpeech" ? `The ${targetVoice} speaker is the target. Press play when you are ready.` : `The ${targetVoice} speaker is the target. Press play when you are ready.`;
  $("playButton").disabled = false;
  $("playButton").hidden = false;
  $("responseForm").hidden = true;
  $("effortSlider").value = 50; $("effortValue").value = 50;
  keywordInputs.forEach((input) => { input.value = ""; });
  $("responseError").textContent = "";
  state.trialStartedAt = new Date();
  showScreen("trial"); updateProgress();
}

async function handlePlay() {
  const button = $("playButton");
  button.disabled = true;
  $("trialStatus").textContent = "Loading audio…";
  try {
    $("trialStatus").textContent = "Audio playing…";
    await playMixedAudio(currentTrial());
    button.hidden = true;
    $("trialStatus").textContent = "Audio complete. Enter your response below.";
    $("trialHeading").textContent = "What did you hear?";
    $("responseForm").hidden = false;
    keywordInputs[0].focus();
  } catch (error) {
    button.disabled = false;
    $("trialStatus").textContent = `${error.message}. Ask the researcher to check the audio paths in materials.csv.`;
  }
}

function normalizeWord(word) { return word.toLowerCase().trim().replace(/[^a-z0-9']/g, ""); }

function scoreKeywords(responses, trial) {
  const expected = [1,2,3,4,5].map((n) => normalizeWord(trial[`keyword_${n}`]));
  const remaining = [...expected];
  let score = 0;
  responses.map(normalizeWord).forEach((response) => {
    const index = remaining.indexOf(response);
    if (response && index >= 0) { score += 1; remaining.splice(index, 1); }
  });
  return score;
}

function saveResponse(event) {
  event.preventDefault();
  const responses = keywordInputs.map((input) => input.value.trim());
  const trial = currentTrial();
  const endedAt = new Date();
  state.results.push({
    participant_id: state.participantId,
    consented_at: state.consentedAt,
    age_eligible: state.pretest.age_eligible,
    native_language: state.pretest.native_language,
    english_listening_ability: state.pretest.english_listening_ability,
    english_background: state.pretest.english_background,
    english_years: state.pretest.english_years,
    hearing_loss: state.pretest.hearing_loss,
    hearing_device: state.pretest.hearing_device,
    temporary_hearing_condition: state.pretest.temporary_hearing_condition,
    phase: state.phase,
    presentation_order: state.results.length + 1,
    phase_order: state.trialIndex + 1,
    trial_id: trial.id,
    sentence: trial.sentence,
    sentence_audio: trial.sentence_audio,
    target_gender: trial.target_gender,
    experimental_condition: `${trial.target_gender}_${maskerSettings(trial).condition}`,
    masker_condition: maskerSettings(trial).condition,
    masker_gender: trial.masker_gender,
    masker_audio: maskerSettings(trial).path,
    snr_db: maskerSettings(trial).snrDb,
    masker_offset_seconds: state.lastPlayback ? Number(state.lastPlayback.masker_offset_seconds.toFixed(3)) : "",
    masker_segment_seconds: state.lastPlayback ? Number(state.lastPlayback.masker_segment_seconds.toFixed(3)) : "",
    masker_onset_seconds: state.lastPlayback ? state.lastPlayback.masker_onset_seconds : "",
    target_onset_seconds: state.lastPlayback ? state.lastPlayback.target_onset_seconds : "",
    expected_keywords: [1,2,3,4,5].map((n) => trial[`keyword_${n}`]).join(" | "),
    response_keywords: responses.join(" | "),
    keyword_score: scoreKeywords(responses, trial),
    keyword_percent: scoreKeywords(responses, trial) * 20,
    listening_effort: Number($("effortSlider").value),
    response_time_ms: endedAt - state.trialStartedAt,
    source: trial.source || "",
    trial_started_at: state.trialStartedAt.toISOString(),
    trial_ended_at: endedAt.toISOString(),
  });
  state.trialIndex += 1;
  if (state.trialIndex < state.queue.length) renderTrial();
  else if (state.phase !== "main") {
    $("extraPractice").hidden = state.optionalPracticeUsed || !state.optionalPractice.length;
    showScreen("break");
  }
  else finishExperiment();
  updateProgress();
}

function startPhase(phase) {
  state.phase = phase;
  state.queue = phase === "practice" ? state.practice : phase === "optional_practice" ? state.optionalPractice : state.main;
  state.trialIndex = 0;
  renderTrial();
}

function finishExperiment() {
  const mainResults = state.results.filter((row) => row.phase === "main");
  const avgScore = mainResults.length ? mainResults.reduce((sum, row) => sum + row.keyword_percent, 0) / mainResults.length : 0;
  const avgEffort = mainResults.length ? mainResults.reduce((sum, row) => sum + row.listening_effort, 0) / mainResults.length : 0;
  $("summary").innerHTML = `<div><span>Main trials</span><strong>${mainResults.length}</strong></div><div><span>File ID</span><strong>${escapeHtml(state.participantId)}</strong></div>`;
  state.summary = { average_keyword_percent: avgScore, average_listening_effort: avgEffort, completed_at: new Date().toISOString() };
  $("progressText").textContent = "Study complete"; $("progressBar").style.width = "100%";
  showScreen("finish");
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[char]));
}

function csvEscape(value) {
  const string = value == null ? "" : String(value);
  return /[",\n\r]/.test(string) ? `"${string.replace(/"/g, '""')}"` : string;
}

function download(name, content, type) {
  const blob = new Blob([content], { type });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob); link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function exportCsv() {
  const headers = Object.keys(state.results[0] || {});
  const content = [headers.join(","), ...state.results.map((row) => headers.map((header) => csvEscape(row[header])).join(","))].join("\r\n");
  download(`${state.participantId}_listening_study.csv`, content, "text/csv;charset=utf-8");
}

function exportJson() {
  download(`${state.participantId}_listening_study.json`, JSON.stringify({ participant_id: state.participantId, consented_at: state.consentedAt, pretest: state.pretest, started_at: state.startedAt, ...state.summary, trials: state.results }, null, 2), "application/json");
}

$("startButton").addEventListener("click", () => showScreen("consent"));
$("consentForm").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!$("consent").checked) {
    $("consentError").textContent = "You must provide consent before continuing.";
    $("consent").focus();
    return;
  }
  $("consentError").textContent = "";
  state.consentedAt = new Date().toISOString();
  state.startedAt = state.consentedAt;
  showScreen("pretest-participant");
});
$("participantForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const id = $("participantId").value.trim();
  if (!/^[A-Za-z0-9]{4,8}$/.test(id)) {
    $("participantError").textContent = "Use 4–8 letters or numbers.";
    $("participantId").focus();
    return;
  }
  $("participantError").textContent = "";
  state.participantId = id;
  state.pretest.age_eligible = selectedValue(event.currentTarget, "age_eligible");
  if (state.pretest.age_eligible === "No") {
    showScreen("ineligible");
    return;
  }
  showScreen("pretest-language");
});
$("languageForm").addEventListener("submit", (event) => {
  event.preventDefault();
  state.pretest.native_language = $("nativeLanguage").value.trim();
  state.pretest.english_listening_ability = selectedValue(event.currentTarget, "english_listening_ability");
  state.pretest.english_background = selectedValue(event.currentTarget, "english_background");
  if (state.pretest.english_background === "No") {
    showScreen("pretest-experience");
  } else {
    state.pretest.english_years = "Not applicable";
    showScreen("pretest-hearing");
  }
});
$("experienceForm").addEventListener("submit", (event) => {
  event.preventDefault();
  state.pretest.english_years = selectedValue(event.currentTarget, "english_years");
  showScreen("pretest-hearing");
});
$("hearingForm").addEventListener("submit", (event) => {
  event.preventDefault();
  state.pretest.hearing_loss = selectedValue(event.currentTarget, "hearing_loss");
  state.pretest.hearing_device = selectedValue(event.currentTarget, "hearing_device");
  state.pretest.temporary_hearing_condition = selectedValue(event.currentTarget, "temporary_hearing_condition");
  showScreen("setup");
});
$("testToneButton").addEventListener("click", playSetupSound);
$("setupContinue").addEventListener("click", () => showScreen("instructions"));
$("instructionsContinue").addEventListener("click", () => startPhase("practice"));
$("playButton").addEventListener("click", handlePlay);
$("responseForm").addEventListener("submit", saveResponse);
$("effortSlider").addEventListener("input", (event) => { $("effortValue").value = event.target.value; });
$("mainContinue").addEventListener("click", () => startPhase("main"));
$("extraPractice").addEventListener("click", () => {
  state.optionalPracticeUsed = true;
  startPhase("optional_practice");
});
$("downloadCsv").addEventListener("click", exportCsv);
$("downloadJson").addEventListener("click", exportJson);

loadMaterials().catch((error) => {
  $("fatalError").textContent = `${error.message} Open this site through a web server or GitHub Pages; materials cannot load when index.html is opened directly from a folder.`;
  showScreen("error");
});
