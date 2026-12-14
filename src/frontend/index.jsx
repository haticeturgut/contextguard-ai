import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Badge,
  Box,
  Button,
  Em,
  Heading,
  Inline,
  Link,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Text,
  xcss,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const HISTORY_LIMIT = 5;

const ACTION_META = {
  UPDATE: { appearance: 'inprogress' },
  CREATE: { appearance: 'success' },
  NO_ACTION: { appearance: 'default' },
  ERROR: { appearance: 'removed' },
};

const STATUS_META = {
  PENDING: { appearance: 'moved', hint: 'Onayınız bekleniyor' },
  APPLIED: { appearance: 'success', hint: "Confluence'a uygulandı" },
  REJECTED: { appearance: 'removed', hint: 'Öneri reddedildi' },
  NO_ACTION: { appearance: 'default', hint: 'Doküman değişikliği gerekmedi' },
  FAILED: { appearance: 'removed', hint: 'Analiz başarısız oldu' },
};

const cardStyle = xcss({
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'border.radius',
  padding: 'space.150',
});
const oldRuleStyle = xcss({
  backgroundColor: 'color.background.danger',
  borderRadius: 'border.radius',
  padding: 'space.100',
});
const newRuleStyle = xcss({
  backgroundColor: 'color.background.success',
  borderRadius: 'border.radius',
  padding: 'space.100',
});
const reasonStyle = xcss({
  backgroundColor: 'color.background.neutral',
  borderRadius: 'border.radius',
  padding: 'space.100',
});

function formatDate(iso, locale) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  try {
    return date.toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' });
  } catch (error) {
    return date.toISOString();
  }
}

const isAbsoluteUrl = (url) => typeof url === 'string' && /^https?:\/\//i.test(url);
const getActionMeta = (action) => ACTION_META[action] ?? { appearance: 'default' };
const getStatusMeta = (status) => STATUS_META[status] ?? { appearance: 'default', hint: '' };
const getStatus = (record) => record?.status ?? 'FAILED';

const ConflictCard = ({ conflict, index }) => (
  <Box xcss={cardStyle}>
    <Stack space="space.100">
      <Inline alignBlock="center">
        <Badge appearance="important">{`Çelişki #${index + 1}`}</Badge>
      </Inline>

      <Box xcss={oldRuleStyle}>
        <Stack space="space.050">
          <Text><Strong>Eski Kural</Strong></Text>
          <Text>{conflict.old_rule || '—'}</Text>
        </Stack>
      </Box>

      <Box xcss={newRuleStyle}>
        <Stack space="space.050">
          <Text><Strong>Yeni Karar</Strong></Text>
          <Text>{conflict.new_rule || '—'}</Text>
        </Stack>
      </Box>

      <Box xcss={reasonStyle}>
        <Stack space="space.050">
          <Text><Strong>Gerekçe</Strong></Text>
          <Text>{conflict.reason || '—'}</Text>
        </Stack>
      </Box>
    </Stack>
  </Box>
);

const PageReference = ({ decision }) => {
  const { pageTitle, pageUrl } = decision;

  if (pageTitle && isAbsoluteUrl(pageUrl)) {
    return (
      <Link href={pageUrl} openNewTab>
        {pageTitle}
      </Link>
    );
  }
  if (pageTitle) {
    return <Text>{pageTitle}</Text>;
  }
  return <Text>—</Text>;
};

const DecisionSection = ({
  decision,
  locale,
  applying,
  rejecting,
  reanalyzing,
  actionError,
  onApply,
  onReject,
  onReanalyze,
}) => {
  const status = getStatus(decision);
  const statusMeta = getStatusMeta(status);
  const actionMeta = getActionMeta(decision.action);
  const isPending = status === 'PENDING';
  const isFailed = status === 'FAILED';
  const conflicts = Array.isArray(decision.conflicts) ? decision.conflicts : [];

  return (
    <Stack space="space.150">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Lozenge appearance={statusMeta.appearance} isBold>{status}</Lozenge>
        <Lozenge appearance={actionMeta.appearance}>{decision.action ?? 'ERROR'}</Lozenge>
        {statusMeta.hint ? <Text>{statusMeta.hint}</Text> : null}
      </Inline>
      <Em>{`Analiz zamanı: ${formatDate(decision.timestamp, locale)}`}</Em>

      {isFailed ? (
        <SectionMessage appearance="error" title="Yapay zeka analizi tamamlanamadı">
          <Text>{decision.errorMessage || 'Servis geçici olarak yanıt veremedi.'}</Text>
          <Box paddingBlockStart="space.100">
            <Button appearance="primary" isLoading={reanalyzing} onClick={onReanalyze}>
              Tekrar Analiz Et
            </Button>
          </Box>
        </SectionMessage>
      ) : null}

      {isPending ? (
        <SectionMessage appearance="warning" title="Onayınız bekleniyor">
          <Text>
            ContextGuard AI Confluence'da bir değişiklik öneriyor. Siz onaylayana kadar Confluence'a hiçbir
            şey yazılmaz.
          </Text>
        </SectionMessage>
      ) : null}

      {!isFailed ? (
        <Stack space="space.050">
          <Text><Strong>{isPending ? 'Önerilen Özet' : 'Karar Özeti'}</Strong></Text>
          <Text>{decision.decision_summary || '—'}</Text>
        </Stack>
      ) : null}

      {isPending ? (
        <Stack space="space.050">
          <Text><Strong>Hedef</Strong></Text>
          {decision.action === 'UPDATE' ? (
            <Text>{`Mevcut sayfa güncellenecek: ${decision.pageTitle ?? '—'}`}</Text>
          ) : (
            <Text>Yeni bir Confluence sayfası oluşturulacak.</Text>
          )}
        </Stack>
      ) : null}

      {status === 'APPLIED' ? (
        <Stack space="space.050">
          <Text><Strong>Confluence Sayfası</Strong></Text>
          <PageReference decision={decision} />
        </Stack>
      ) : null}

      {status === 'REJECTED' ? (
        <SectionMessage appearance="information">
          <Text>Öneri reddedildi; Confluence'a hiçbir değişiklik yazılmadı.</Text>
        </SectionMessage>
      ) : null}

      {!isFailed && conflicts.length === 0 ? (
        status === 'NO_ACTION' ? null : (
          <SectionMessage appearance="success">
            <Text>Bu görev için dokümanlarla çelişki tespit edilmedi.</Text>
          </SectionMessage>
        )
      ) : null}

      {conflicts.length > 0 ? (
        <Stack space="space.100">
          <Inline space="space.100" alignBlock="center">
            <Heading size="small" as="h4">Tespit Edilen Çelişkiler</Heading>
            <Badge appearance="important">{String(conflicts.length)}</Badge>
          </Inline>
          {conflicts.map((conflict, index) => (
            <ConflictCard key={`conflict-${index}`} conflict={conflict} index={index} />
          ))}
        </Stack>
      ) : null}

      {isPending ? (
        <Stack space="space.100">
          {actionError ? (
            <SectionMessage appearance="error" title="İşlem tamamlanamadı">
              <Text>{actionError}</Text>
            </SectionMessage>
          ) : null}
          <Inline space="space.100">
            <Button appearance="primary" isLoading={applying} isDisabled={rejecting} onClick={onApply}>
              Confluence'a Uygula
            </Button>
            <Button isLoading={rejecting} isDisabled={applying} onClick={onReject}>
              Reddet
            </Button>
          </Inline>
        </Stack>
      ) : null}
    </Stack>
  );
};

const HistorySection = ({ logs, error, locale }) => (
  <Stack space="space.100">
    <Heading size="small" as="h4">Son Kurumsal Hafıza Güncellemeleri</Heading>

    {error ? (
      <SectionMessage appearance="warning">
        <Text>{`Geçmiş yüklenemedi: ${error}`}</Text>
      </SectionMessage>
    ) : null}

    {!error && logs.length === 0 ? <Text>Henüz kayıtlı bir güncelleme yok.</Text> : null}

    {logs.map((log, index) => {
      const status = getStatus(log);
      return (
        <Stack key={log.id ?? `log-${index}`} space="space.025">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Lozenge appearance={getActionMeta(log.action).appearance}>{log.action ?? 'ERROR'}</Lozenge>
            <Lozenge appearance={getStatusMeta(status).appearance}>{status}</Lozenge>
            <Strong>{log.issueKey}</Strong>
            <Em>{formatDate(log.timestamp, locale)}</Em>
          </Inline>
          <Text>{log.pageTitle || log.decision_summary || '—'}</Text>
        </Stack>
      );
    })}
  </Stack>
);


const ProjectDashboard = ({ logs, error, locale, onRefresh, refreshing }) => {
  const [busyKey, setBusyKey] = useState(null);
  const [busyAction, setBusyAction] = useState(null);
  const [expandedKeys, setExpandedKeys] = useState({});
  const [rowError, setRowError] = useState(null);

  const handleRowAction = async (resolverName, targetKey, actionType) => {
    setBusyKey(targetKey);
    setBusyAction(actionType);
    setRowError(null);
    try {
      const res = await invoke(resolverName, { issueKey: targetKey });
      if (!res?.success) {
        setRowError(`${targetKey}: ${res?.error ?? 'İşlem başarısız'}`);
      }
    } catch (err) {
      setRowError(`${targetKey}: ${err?.message ?? 'Bilinmeyen hata'}`);
    }
    await onRefresh(true);
    setBusyKey(null);
    setBusyAction(null);
  };

  const toggleExpand = (key) => {
    setExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  // const pendingLogs = logs.filter((l) => getStatus(l) === 'PENDING');
  // const appliedCount = logs.filter((l) => getStatus(l) === 'APPLIED').length;
  // const rejectedCount = logs.filter((l) => getStatus(l) === 'REJECTED').length;
  // const otherLogs = logs.filter((l) => getStatus(l) !== 'PENDING');

  const pendingLogs = logs.filter((l) => getStatus(l) === 'PENDING');
  const failedLogs = logs.filter((l) => getStatus(l) === 'FAILED');
  const appliedCount = logs.filter((l) => getStatus(l) === 'APPLIED').length;
  const rejectedCount = logs.filter((l) => getStatus(l) === 'REJECTED').length;
  const otherLogs = logs.filter((l) => getStatus(l) !== 'PENDING' && getStatus(l) !== 'FAILED');

  return (
    <Stack space="space.200">
      <Inline spread="space-between" alignBlock="center">
        <Heading size="medium" as="h2">ContextGuard AI · Kurumsal Hafıza Kontrol Merkezi</Heading>
        <Button appearance="subtle" isLoading={refreshing} onClick={() => onRefresh(true)}>
          Listeyi Yenile
        </Button>
      </Inline>

      <Inline space="space.150" shouldWrap>
        <Badge appearance="important">{`Onay Bekleyen: ${pendingLogs.length}`}</Badge>
        <Badge appearance="added">{`Uygulanan: ${appliedCount}`}</Badge>
        <Badge appearance="default">{`Reddedilen: ${rejectedCount}`}</Badge>
      </Inline>

      {error ? (
        <SectionMessage appearance="error" title="Kayıtlar yüklenemedi">
          <Text>{error}</Text>
        </SectionMessage>
      ) : null}

      {rowError ? (
        <SectionMessage appearance="error" title="İşlem hatası">
          <Text>{rowError}</Text>
        </SectionMessage>
      ) : null}

      <Heading size="small" as="h3">{`Onay Bekleyen Güncellemeler (${pendingLogs.length})`}</Heading>
      {pendingLogs.length === 0 ? (
        <SectionMessage appearance="success">
          <Text>Şu anda onay bekleyen bir doküman değişikliği bulunmuyor.</Text>
        </SectionMessage>
      ) : (
        pendingLogs.map((item) => {
          const conflicts = Array.isArray(item.conflicts) ? item.conflicts : [];
          const isExpanded = Boolean(expandedKeys[item.issueKey]);
          const isRowBusy = busyKey === item.issueKey;

          return (
            <Box key={item.id ?? item.issueKey} xcss={cardStyle}>
              <Stack space="space.100">
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Lozenge appearance="moved" isBold>PENDING</Lozenge>
                  <Lozenge appearance={getActionMeta(item.action).appearance}>{item.action}</Lozenge>
                  <Strong>{`${item.issueKey} — ${item.issueSummary || ''}`}</Strong>
                  <Em>{formatDate(item.timestamp, locale)}</Em>
                </Inline>

                <Text>{item.decision_summary || '—'}</Text>
                <Text><Strong>{`Hedef Sayfa: ${item.pageTitle || 'Yeni Confluence Sayfası'}`}</Strong></Text>

                <Inline space="space.100" shouldWrap>
                  <Button
                    appearance="primary"
                    isLoading={isRowBusy && busyAction === 'apply'}
                    isDisabled={Boolean(busyKey && !isRowBusy)}
                    onClick={() => handleRowAction('applyConfluenceUpdate', item.issueKey, 'apply')}
                  >
                    Confluence'a Uygula
                  </Button>
                  <Button
                    isLoading={isRowBusy && busyAction === 'reanalyze'}
                    isDisabled={Boolean(busyKey && !isRowBusy)}
                    onClick={() => handleRowAction('reanalyzeIssue', item.issueKey, 'reanalyze')}
                  >
                    Tekrar Analiz Et
                  </Button>
                  <Button
                    appearance="subtle"
                    isLoading={isRowBusy && busyAction === 'reject'}
                    isDisabled={Boolean(busyKey && !isRowBusy)}
                    onClick={() => handleRowAction('rejectConfluenceUpdate', item.issueKey, 'reject')}
                  >
                    Reddet
                  </Button>
                  {conflicts.length > 0 ? (
                    <Button appearance="subtle" onClick={() => toggleExpand(item.issueKey)}>
                      {isExpanded
                        ? 'Çelişkileri Gizle'
                        : `Çelişkileri Göster (${conflicts.length})`}
                    </Button>
                  ) : null}
                </Inline>

                {isExpanded && conflicts.length > 0 ? (
                  <Stack space="space.100">
                    {conflicts.map((conflict, idx) => (
                      <ConflictCard key={`${item.issueKey}-c-${idx}`} conflict={conflict} index={idx} />
                    ))}
                  </Stack>
                ) : null}
              </Stack>
            </Box>
          );
        })
      )}
      

      {failedLogs.length > 0 ? (
  <Stack space="space.100">
    <Heading size="small" as="h3">{`Başarısız Analizler (${failedLogs.length})`}</Heading>
    {failedLogs.map((item) => {
      const isRowBusy = busyKey === item.issueKey;
      return (
        <Box key={item.id ?? item.issueKey} xcss={cardStyle}>
          <Inline spread="space-between" alignBlock="center" shouldWrap>
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Lozenge appearance="removed" isBold>FAILED</Lozenge>
              <Strong>{`${item.issueKey} — ${item.issueSummary || ''}`}</Strong>
              <Text>{item.errorMessage || 'Yapay zeka analizi tamamlanamadı.'}</Text>
            </Inline>
            <Button
              isLoading={isRowBusy && busyAction === 'reanalyze'}
              isDisabled={Boolean(busyKey && !isRowBusy)}
              onClick={() => handleRowAction('reanalyzeIssue', item.issueKey, 'reanalyze')}
            >
              Tekrar Analiz Et
            </Button>
          </Inline>
        </Box>
      );
    })}
  </Stack>
) : null}
      <HistorySection logs={otherLogs} error={null} locale={locale} />
    </Stack>
  );
};




const App = () => {
  const context = useProductContext();
  const issueKey = context?.extension?.issue?.key;
  const isContextReady = Boolean(context);
  const locale = String(context?.locale ?? 'tr-TR').replace('_', '-');

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [reanalyzing, setReanalyzing] = useState(false);
  const [decision, setDecision] = useState(null);
  const [decisionError, setDecisionError] = useState(null);
  const [logs, setLogs] = useState([]);
  const [logsError, setLogsError] = useState(null);
  const [lastChecked, setLastChecked] = useState(null);

  const [applying, setApplying] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [actionError, setActionError] = useState(null);

  const loadData = useCallback(
    async (isRefresh = false) => {
      if (!isContextReady) return;

      if (isRefresh) setRefreshing(true);
      else setLoading(true);

      const tasks = [invoke('getDecisionLogs')];
      if (issueKey) {
        tasks.unshift(invoke('getIssueDecision', { issueKey }));
      }

      const results = await Promise.allSettled(tasks);
      const decisionResult = issueKey ? results[0] : null;
      const logsResult = issueKey ? results[1] : results[0];

      if (decisionResult) {
        if (decisionResult.status === 'fulfilled') {
          setDecision(decisionResult.value ?? null);
          setDecisionError(null);
        } else {
          setDecisionError(decisionResult.reason?.message ?? 'Bilinmeyen hata');
        }
      }

      if (logsResult.status === 'fulfilled') {
        const sorted = [...(logsResult.value ?? [])].sort(
          (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
        );
        setLogs(issueKey ? sorted.slice(0, HISTORY_LIMIT) : sorted);
        setLogsError(null);
      } else {
        setLogsError(logsResult.reason?.message ?? 'Bilinmeyen hata');
      }

      setLastChecked(new Date());
      setLoading(false);
      setRefreshing(false);
    },
    [isContextReady, issueKey]
  );

  useEffect(() => {
    loadData(false);
  }, [loadData]);

  const runDecisionAction = async (resolverName, setBusy) => {
    setBusy(true);
    setActionError(null);
    try {
      const result = await invoke(resolverName, { issueKey });
      if (!result?.success) {
        setActionError(result?.error ?? 'Bilinmeyen hata');
      }
    } catch (error) {
      setActionError(error?.message ?? 'Bilinmeyen hata');
    }
    await loadData(true);
    setBusy(false);
  };

  const handleApply = () => runDecisionAction('applyConfluenceUpdate', setApplying);
  const handleReject = () => runDecisionAction('rejectConfluenceUpdate', setRejecting);
  const handleReanalyze = () => runDecisionAction('reanalyzeIssue', setReanalyzing);

  if (!isContextReady || loading) {
    return <Spinner size="medium" label="ContextGuard AI yükleniyor" />;
  }

  if (!issueKey) {
    return (
      <ProjectDashboard
        logs={logs}
        error={logsError}
        locale={locale}
        onRefresh={loadData}
        refreshing={refreshing}
      />
    );
  }

  return (
    <Stack space="space.200">
      <Inline spread="space-between" alignBlock="center">
        <Heading size="small" as="h3">{`ContextGuard AI · ${issueKey}`}</Heading>
        <Inline space="space.100">
          <Button
            appearance="subtle"
            spacing="compact"
            isLoading={reanalyzing}
            isDisabled={applying || rejecting || refreshing}
            onClick={handleReanalyze}
          >
            Tekrar Analiz Et
          </Button>
          <Button
            appearance="subtle"
            spacing="compact"
            isLoading={refreshing}
            isDisabled={applying || rejecting || reanalyzing}
            onClick={() => loadData(true)}
          >
            Yenile
          </Button>
        </Inline>
      </Inline>
      {lastChecked ? <Em>{`Son kontrol: ${lastChecked.toLocaleTimeString(locale)}`}</Em> : null}

      {decisionError ? (
        <SectionMessage appearance="error" title="Karar kaydı okunamadı">
          <Text>{decisionError}</Text>
        </SectionMessage>
      ) : decision ? (
        <DecisionSection
          decision={decision}
          locale={locale}
          applying={applying}
          rejecting={rejecting}
          reanalyzing={reanalyzing}
          actionError={actionError}
          onApply={handleApply}
          onReject={handleReject}
          onReanalyze={handleReanalyze}
        />
      ) : (
        <Stack space="space.100">
          <SectionMessage appearance="information">
            <Text>
              Bu görev tamamlandığında (Done) ContextGuard AI ilgili Confluence dokümanlarını analiz edip
              onayınıza sunacaktır.
            </Text>
          </SectionMessage>
          <Button appearance="primary" isLoading={reanalyzing} onClick={handleReanalyze}>
            Şimdi Analiz Et
          </Button>
        </Stack>
      )}

      <HistorySection logs={logs} error={logsError} locale={locale} />
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);