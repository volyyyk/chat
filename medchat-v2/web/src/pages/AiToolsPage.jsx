/**
 * ИИ-инструменты: расшифровка голосового файла (Whisper) и черновик
 * рецепта/МКБ по заметкам консультации. Черновик всегда требует проверки
 * врачом: сервер помечает его requiresDoctorConfirmation.
 */
import React, { useState } from 'react';
import { aiClient, buildDraftPayload } from '../services/aiClient';

const ICD_HINT = 'Например: J06.9 ОРВИ, K29.7 Гастрит';

const AiToolsPage = () => {
  const [audioBusy, setAudioBusy] = useState(false);
  const [audioError, setAudioError] = useState('');
  const [transcript, setTranscript] = useState('');
  const [audioFile, setAudioFile] = useState(null);

  const [notes, setNotes] = useState('');
  const [draftBusy, setDraftBusy] = useState(false);
  const [draftError, setDraftError] = useState('');
  const [draft, setDraft] = useState(null);
  const [copyStatus, setCopyStatus] = useState('');

  const handleTranscribe = async (event) => {
    event.preventDefault();
    if (!audioFile) {
      setAudioError('Выберите аудиофайл');
      return;
    }
    setAudioBusy(true);
    setAudioError('');
    setTranscript('');
    try {
      const res = await aiClient.transcribe(audioFile, audioFile.name || 'voice.webm');
      setTranscript((res && res.data && res.data.text) || '');
    } catch (err) {
      setAudioError(err.message || 'Не удалось расшифровать аудио');
    } finally {
      setAudioBusy(false);
    }
  };

  const handleDraft = async (event) => {
    event.preventDefault();
    if (!notes.trim()) {
      setDraftError('Опишите жалобы и ход консультации');
      return;
    }
    setDraftBusy(true);
    setDraftError('');
    setDraft(null);
    setCopyStatus('');
    try {
      const res = await aiClient.prescriptionDraft(buildDraftPayload({ text: notes }));
      setDraft((res && res.data && res.data.draft) || null);
    } catch (err) {
      setDraftError(err.message || 'Не удалось подготовить черновик');
    } finally {
      setDraftBusy(false);
    }
  };

  const draftText = draft
    ? [
        draft.chiefComplaint ? 'Жалобы: ' + draft.chiefComplaint : '',
        draft.anamnesis ? 'Анамнез: ' + draft.anamnesis : '',
        (draft.suggestedDiagnoses || []).length
          ? 'Диагнозы: ' + draft.suggestedDiagnoses.map((d) => `${d.icd10} ${d.title}`).join('; ')
          : '',
        (draft.medications || []).length
          ? 'Назначения: ' + draft.medications.map((m) => `${m.name} ${m.dose || ''} ${m.frequency || ''}`).join('; ')
          : '',
        (draft.recommendations || []).length ? 'Рекомендации: ' + draft.recommendations.join('; ') : '',
        (draft.redFlags || []).length ? 'Красные флаги: ' + draft.redFlags.join('; ') : '',
        draft.followUp ? 'Контроль: ' + draft.followUp : '',
      ]
        .filter(Boolean)
        .join('\n')
    : '';

  const copyDraft = async () => {
    try {
      if (navigator.clipboard && draftText) {
        await navigator.clipboard.writeText(draftText);
        setCopyStatus('Черновик скопирован');
      }
    } catch (err) {
      setCopyStatus('Не удалось скопировать');
    }
  };

  return (
    <div>
      <div className="page-head">
        <div>
          <p className="eyebrow">ИИ-ПОМОЩНИК</p>
          <h1>ИИ-инструменты</h1>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <h3 style={{ marginTop: 0 }}>Расшифровка голосового сообщения</h3>
        <p className="muted" style={{ fontSize: 14 }}>
          Аудиофайл обрабатывается на сервере (Whisper) и превращается в текст. Файл не
          сохраняется в трассах — только хеши и метрики.
        </p>
        <form onSubmit={handleTranscribe}>
          <div className="row">
            <input
              type="file"
              accept="audio/*"
              aria-label="Аудиофайл для расшифровки"
              onChange={(e) => setAudioFile((e.target.files && e.target.files[0]) || null)}
            />
            <button type="submit" className="btn btn-primary" disabled={audioBusy}>
              {audioBusy ? 'Расшифровываем…' : 'Расшифровать'}
            </button>
          </div>
        </form>
        {audioError ? (
          <div className="alert alert-error" role="alert" style={{ marginTop: 12 }}>{audioError}</div>
        ) : null}
        {transcript ? (
          <div className="card" style={{ marginTop: 12 }}>
            <div className="card-row"><span className="label">Текст</span><span>{transcript}</span></div>
          </div>
        ) : null}
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Черновик рецепта и МКБ</h3>
        <p className="muted" style={{ fontSize: 14 }}>
          Опишите жалобы, анамнез и назначения — ИИ предложит структуру и коды МКБ-10.
          Это черновик: врач обязан проверить и подтвердить каждый пункт. {ICD_HINT}.
        </p>
        <form onSubmit={handleDraft}>
          <label htmlFor="ai-notes">Заметки консультации</label>
          <textarea
            id="ai-notes"
            rows={6}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Пациент 34 года, температура 38.5, боли в горле 3 дня…"
          />
          <div className="row" style={{ marginTop: 12 }}>
            <button type="submit" className="btn btn-primary" disabled={draftBusy}>
              {draftBusy ? 'Готовим черновик…' : 'Сформировать черновик'}
            </button>
          </div>
        </form>
        {draftError ? (
          <div className="alert alert-error" role="alert" style={{ marginTop: 12 }}>{draftError}</div>
        ) : null}
        {draft ? (
          <div className="card" style={{ marginTop: 12 }}>
            <div className="alert alert-warning" role="status">
              Черновик ИИ — проверьте и подтвердите перед назначением.
            </div>
            {draft.chiefComplaint ? (
              <div className="card-row"><span className="label">Жалобы</span><span>{draft.chiefComplaint}</span></div>
            ) : null}
            {draft.anamnesis ? (
              <div className="card-row"><span className="label">Анамнез</span><span>{draft.anamnesis}</span></div>
            ) : null}
            {(draft.suggestedDiagnoses || []).map((item) => (
              <div className="card-row" key={item.icd10}>
                <span className="label">{item.icd10}</span>
                <span>{item.title}</span>
              </div>
            ))}
            {(draft.medications || []).map((med, index) => (
              <div className="card-row" key={med.name + index}>
                <span className="label">Назначение</span>
                <span>{[med.name, med.dose, med.frequency, med.durationDays ? med.durationDays + ' дн.' : ''].filter(Boolean).join(', ')}</span>
              </div>
            ))}
            {(draft.recommendations || []).map((rec, index) => (
              <div className="card-row" key={'rec-' + index}>
                <span className="label">Рекомендация</span>
                <span>{rec}</span>
              </div>
            ))}
            {(draft.redFlags || []).length ? (
              <div className="alert alert-error" role="alert" style={{ marginTop: 8 }}>
                Красные флаги: {draft.redFlags.join('; ')}
              </div>
            ) : null}
            <div className="row" style={{ marginTop: 12 }}>
              <button type="button" className="btn btn-secondary btn-small" onClick={copyDraft}>
                Скопировать черновик
              </button>
              {copyStatus ? <span className="muted">{copyStatus}</span> : null}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
};

export default AiToolsPage;
