/**
 * ИИ-инструменты (мобильный): выжимка переписки с явным согласием,
 * расшифровка голосового файла и черновик рецепта/МКБ для врача.
 */
import React, { useCallback, useState } from 'react';
import {
  View, Text, TouchableOpacity, SafeAreaView, ScrollView, StyleSheet, Switch, ActivityIndicator,
} from 'react-native';
import { TextInput } from 'react-native-paper';
import { MaterialIcons } from '@expo/vector-icons';
import * as DocumentPicker from 'expo-document-picker';
import { useAuth } from '../hooks/useAuth';
import { aiClient } from '../services/aiClient';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles, cardStyles } from '../styles/commonStyles';

const parseDialogue = (raw) => String(raw || '')
  .split('\n')
  .map((line) => line.trim())
  .filter(Boolean)
  .map((line) => {
    const match = /^(врач|доктор|doctor|пациент|patient)\s*:\s*(.+)$/i.exec(line);
    if (!match) return { sender: 'patient', text: line };
    const isDoctorLine = /^(врач|доктор|doctor)$/i.test(match[1]);
    return { sender: isDoctorLine ? 'doctor' : 'patient', text: match[2] };
  });

const AiToolsScreen = ({ navigation }) => {
  const { token, user } = useAuth();
  const isDoctor = user?.role === 'doctor';

  const [dialogue, setDialogue] = useState('');
  const [consent, setConsent] = useState(false);
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summary, setSummary] = useState('');
  const [summaryError, setSummaryError] = useState('');

  const [audioBusy, setAudioBusy] = useState(false);
  const [transcript, setTranscript] = useState('');
  const [audioError, setAudioError] = useState('');

  const [notes, setNotes] = useState('');
  const [draftBusy, setDraftBusy] = useState(false);
  const [draft, setDraft] = useState(null);
  const [draftError, setDraftError] = useState('');

  const handleSummary = useCallback(async () => {
    setSummaryError('');
    if (!consent) {
      setSummaryError('Подтвердите согласие на передачу текста переписки');
      return;
    }
    const messages = parseDialogue(dialogue);
    if (messages.length === 0) {
      setSummaryError('Введите текст переписки');
      return;
    }
    setSummaryBusy(true);
    setSummary('');
    try {
      const res = await aiClient.chatSummary(token, { messages, consent: true });
      setSummary((res && res.data && res.data.summary) || '');
    } catch (err) {
      setSummaryError(err.message || 'Не удалось сформировать выжимку');
    } finally {
      setSummaryBusy(false);
    }
  }, [consent, dialogue, token]);

  const handlePickAudio = useCallback(async () => {
    setAudioError('');
    setTranscript('');
    try {
      const result = await DocumentPicker.getDocumentAsync({ type: 'audio/*', copyToCacheDirectory: true });
      if (result.canceled || !result.assets || !result.assets[0]) return;
      const asset = result.assets[0];
      setAudioBusy(true);
      const res = await aiClient.transcribe(token, {
        uri: asset.uri,
        name: asset.name,
        type: asset.mimeType,
      });
      setTranscript((res && res.data && res.data.text) || '');
    } catch (err) {
      setAudioError(err.message || 'Не удалось расшифровать аудио');
    } finally {
      setAudioBusy(false);
    }
  }, [token]);

  const handleDraft = useCallback(async () => {
    setDraftError('');
    if (!notes.trim()) {
      setDraftError('Опишите жалобы и ход консультации');
      return;
    }
    setDraftBusy(true);
    setDraft(null);
    try {
      const res = await aiClient.prescriptionDraft(token, { text: notes });
      setDraft((res && res.data && res.data.draft) || null);
    } catch (err) {
      setDraftError(err.message || 'Не удалось подготовить черновик');
    } finally {
      setDraftBusy(false);
    }
  }, [notes, token]);

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
          <MaterialIcons name="arrow-back" size={24} color={colors.text.primary} />
        </TouchableOpacity>
        <Text style={textStyles.h4}>ИИ-инструменты</Text>
        <View style={{ width: 40 }} />
      </View>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={cardStyles.cardBase}>
          <Text style={styles.sectionTitle}>Выжимка переписки</Text>
          <Text style={styles.hint}>
            Строки «Врач: …» и «Пациент: …» превращаются в структурированную выжимку:
            жалобы, хронология, препараты, следующие шаги.
          </Text>
          <TextInput
            mode="outlined"
            placeholder={'Пациент: болит горло 3 дня\nВрач: температура?'}
            value={dialogue}
            onChangeText={setDialogue}
            multiline
            numberOfLines={5}
          />
          <View style={styles.switchRow}>
            <Switch value={consent} onValueChange={setConsent} />
            <Text style={styles.switchLabel}>Согласен передать текст переписки для выжимки</Text>
          </View>
          <TouchableOpacity style={buttonStyles.buttonPrimary} onPress={handleSummary} disabled={summaryBusy}>
            {summaryBusy ? <ActivityIndicator color={colors.text.primaryInverse} /> : <Text style={buttonStyles.buttonPrimaryText}>Сформировать выжимку</Text>}
          </TouchableOpacity>
          {summaryError ? <Text style={styles.error}>{summaryError}</Text> : null}
          {summary ? <Text style={styles.result}>{summary}</Text> : null}
        </View>

        <View style={cardStyles.cardBase}>
          <Text style={styles.sectionTitle}>Расшифровка голоса</Text>
          <Text style={styles.hint}>Выберите голосовую запись — сервер вернёт текст (Whisper).</Text>
          <TouchableOpacity style={buttonStyles.buttonSecondary} onPress={handlePickAudio} disabled={audioBusy}>
            {audioBusy ? <ActivityIndicator /> : <Text style={buttonStyles.buttonSecondaryText}>Выбрать аудиофайл</Text>}
          </TouchableOpacity>
          {audioError ? <Text style={styles.error}>{audioError}</Text> : null}
          {transcript ? <Text style={styles.result}>{transcript}</Text> : null}
        </View>

        {isDoctor ? (
          <View style={cardStyles.cardBase}>
            <Text style={styles.sectionTitle}>Черновик рецепта и МКБ</Text>
            <Text style={styles.hint}>
              Черновик ИИ — врач обязан проверить и подтвердить каждый пункт.
            </Text>
            <TextInput
              mode="outlined"
              placeholder="Пациент 34 года, температура 38.5, боль в горле 3 дня…"
              value={notes}
              onChangeText={setNotes}
              multiline
              numberOfLines={5}
            />
            <TouchableOpacity style={buttonStyles.buttonPrimary} onPress={handleDraft} disabled={draftBusy}>
              {draftBusy ? <ActivityIndicator color={colors.text.primaryInverse} /> : <Text style={buttonStyles.buttonPrimaryText}>Сформировать черновик</Text>}
            </TouchableOpacity>
            {draftError ? <Text style={styles.error}>{draftError}</Text> : null}
            {draft ? (
              <View style={styles.draftBox}>
                <Text style={styles.warning}>Черновик ИИ — проверьте и подтвердите.</Text>
                {draft.chiefComplaint ? <Text style={styles.result}>Жалобы: {draft.chiefComplaint}</Text> : null}
                {(draft.suggestedDiagnoses || []).map((item) => (
                  <Text key={item.icd10} style={styles.result}>{item.icd10} — {item.title}</Text>
                ))}
                {(draft.medications || []).map((med, index) => (
                  <Text key={med.name + index} style={styles.result}>
                    {med.name}{med.dose ? ', ' + med.dose : ''}{med.frequency ? ', ' + med.frequency : ''}
                  </Text>
                ))}
                {(draft.recommendations || []).map((rec, index) => (
                  <Text key={'rec-' + index} style={styles.result}>• {rec}</Text>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background.primary },
  header: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: spacing[4], paddingVertical: spacing[3],
  },
  backButton: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  content: { padding: spacing[4], gap: spacing[3] },
  sectionTitle: { ...textStyles.h5, marginBottom: spacing[2] },
  hint: { ...textStyles.caption, marginBottom: spacing[2] },
  switchRow: { flexDirection: 'row', alignItems: 'center', marginVertical: spacing[2] },
  switchLabel: { ...textStyles.caption, flex: 1, marginLeft: spacing[2] },
  result: { ...textStyles.body, marginTop: spacing[2] },
  error: { ...textStyles.caption, color: colors.error[500], marginTop: spacing[2] },
  warning: { ...textStyles.caption, color: colors.error[500] },
  draftBox: { marginTop: spacing[2] },
});

export default AiToolsScreen;
