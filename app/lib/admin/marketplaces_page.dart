import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../core/session.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/dialogs.dart';
import '../widgets/page.dart';
import '../widgets/poll.dart';
import '../widgets/states.dart';
import '../widgets/stickers.dart';
import 'browser_connect.dart';
import 'ebay_connect.dart';
import 'import_progress.dart';

class MarketplacesPage extends ConsumerWidget {
  const MarketplacesPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final accounts = ref.watch(accountsProvider);
    final marketplaces = ref.watch(marketplacesProvider);
    return Poll(
      // Imports and sales checks finish on their own time.
      every: const Duration(seconds: 10),
      onTick: () => ref
        ..invalidate(accountsProvider)
        ..invalidate(statsProvider),
      child: AppPage(
        title: 'Marketplaces',
        intro: 'The seller accounts OpenVend watches for sales and keeps in step with your inventory.',
        children: [
          AsyncView(
            value: accounts,
            onRetry: () => ref.invalidate(accountsProvider),
            builder: (list) => Column(
              spacing: 16,
              children: [
                for (final a in list)
                  _AccountCard(
                    key: ValueKey(a.id),
                    account: a,
                    marketplace: marketplaces.value?.where((m) => m.id == a.marketplace).firstOrNull,
                  ),
              ],
            ),
          ),
          const SectionTitle('Add an account'),
          AsyncView(
            value: marketplaces,
            onRetry: () => ref.invalidate(marketplacesProvider),
            builder: (list) => RowsCard(
              children: [
                for (final m in list) _AddRow(m),
                if (!list.any((m) => m.id == 'ebay')) const _EbayNotConfigured(),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _AddRow extends ConsumerWidget {
  const _AddRow(this.marketplace);
  final Marketplace marketplace;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final oauth = marketplace.auth == MarketplaceAuth.oauth;
    return ListTile(
      minTileHeight: 72,
      title: Text(marketplace.displayName),
      subtitle: Text(
        oauth
            ? 'You sign in on ${marketplace.displayName}; OpenVend never sees the password.'
            : 'You sign in here, in a browser that runs next to your server. OpenVend never keeps the password.',
      ),
      trailing: OutlinedButton(
        onPressed: () => oauth ? showEbayConnect(context, ref) : showBrowserConnect(context, ref, marketplace),
        child: const Text('Connect'),
      ),
    );
  }
}

class _EbayNotConfigured extends StatelessWidget {
  const _EbayNotConfigured();

  @override
  Widget build(BuildContext context) => ListTile(
    minTileHeight: 72,
    title: const Text('eBay'),
    subtitle: const Text("Needs your own eBay API keys in the server's .env file first."),
    trailing: OutlinedButton(
      onPressed: () => launchUrl(Uri.parse('https://github.com/cirkuitnet/openvend/blob/main/docs/ebay.md')),
      child: const Text('Setup guide'),
    ),
  );
}

class _AccountCard extends ConsumerWidget {
  const _AccountCard({super.key, required this.account, required this.marketplace});
  final Account account;
  final Marketplace? marketplace;

  bool get _oauth => marketplace?.auth == MarketplaceAuth.oauth || account.marketplace == 'ebay';

  Future<void> _update(WidgetRef ref, UpdateAccountRequest body) async {
    await ref.read(apiProvider).accounts.updateAccount(id: account.id, body: body);
    ref.invalidate(accountsProvider);
  }

  Future<void> _queue(BuildContext context, WidgetRef ref, Future<Job> Function() start, String message) async {
    final router = GoRouter.of(context);
    await start();
    ref.invalidate(jobsProvider);
    if (!context.mounted) return;
    showMessage(
      context,
      message,
      action: SnackBarAction(label: 'Activity', onPressed: () => router.go('/activity')),
    );
  }

  Future<void> _disconnect(BuildContext context, WidgetRef ref) async {
    final ok = await confirm(
      context,
      title: 'Disconnect ${account.label}?',
      message:
          'OpenVend forgets this account and its listings, and stops watching it for sales. '
          'Nothing changes on ${marketplaceName(account.marketplace)}. Your items and sales history stay.',
      action: 'Disconnect',
      destructive: true,
    );
    if (!ok || !context.mounted) return;
    await attempt(context, () async {
      await ref.read(apiProvider).accounts.deleteAccount(id: account.id);
      ref.invalidate(accountsProvider);
      refreshInventory(ref.invalidate);
    });
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final api = ref.read(apiProvider).accounts;
    final connected = account.status == AccountStatus.connected;
    final needsAuth = account.status == AccountStatus.needsAuth;
    final name = marketplaceName(account.marketplace);
    final neverSignedIn = account.externalUserId == null;
    // A security check pauses the account with a reason. It is cleared in the same browser.
    final interrupted = account.status == AccountStatus.paused && account.statusReason != null;
    final (color, status) = switch (account.status) {
      AccountStatus.connected => (context.stickers.live, 'Connected'),
      AccountStatus.needsAuth when neverSignedIn => (context.colors.outline, 'Not signed in'),
      AccountStatus.needsAuth => (context.stickers.sold, 'Signed out'),
      AccountStatus.paused => (context.stickers.pending, 'Paused'),
      _ => (context.colors.outline, account.status.toJson()),
    };
    return Card(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 8, 8, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(child: Text(account.label, style: context.text.titleMedium)),
                StatusDot(color: color, label: status),
                MenuAnchor(
                  builder: (_, menu, _) => IconButton(
                    tooltip: 'Account options',
                    icon: const Icon(Icons.more_vert),
                    onPressed: () => menu.isOpen ? menu.close() : menu.open(),
                  ),
                  menuChildren: [
                    MenuItemButton(
                      onPressed: () => showDialog<void>(
                        context: context,
                        builder: (_) => _AccountSettingsDialog(account: account, marketplace: marketplace),
                      ),
                      child: const Text('Name and schedule'),
                    ),
                    MenuItemButton(
                      onPressed: () => showDialog<void>(context: context, builder: (_) => _ImportsDialog(account)),
                      child: const Text('Past imports'),
                    ),
                    if (connected)
                      MenuItemButton(
                        onPressed: () => attempt(
                          context,
                          () => _update(ref, const UpdateAccountRequest(status: UpdateAccountRequestStatus.paused)),
                        ),
                        child: const Text('Pause'),
                      ),
                    MenuItemButton(onPressed: () => _disconnect(context, ref), child: const Text('Disconnect')),
                  ],
                ),
              ],
            ),
            Padding(
              padding: const EdgeInsets.only(right: 8),
              child: Text(
                [
                  if (account.salesCheckedUntil != null) 'Sales checked ${ago(account.salesCheckedUntil!)}',
                  account.lastImportAt == null ? 'Never imported' : 'Imported ${ago(account.lastImportAt!)}',
                ].join('. '),
                style: context.text.bodySmall,
              ),
            ),
            if (needsAuth && neverSignedIn)
              Padding(
                padding: const EdgeInsets.only(top: 12, right: 8),
                child: Text('Sign in to $name to start watching it for sales.'),
              )
            else if (!connected)
              Padding(
                padding: const EdgeInsets.fromLTRB(0, 12, 8, 0),
                child: ErrorNote(
                  account.statusReason ??
                      (needsAuth
                          ? '$name signed OpenVend out. Until you sign in again, sales there go unnoticed.'
                          : "Paused. OpenVend isn't watching this account for sales."),
                ),
              ),
            if (account.importProgress case final progress?) ImportProgressView(account, progress),
            const SizedBox(height: 14),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                if (needsAuth || (interrupted && !_oauth))
                  FilledButton(
                    onPressed: () => _oauth
                        ? showEbayConnect(context, ref, account: account)
                        : showBrowserSignIn(context, ref, account),
                    child: Text(
                      interrupted
                          ? 'Open $name'
                          : neverSignedIn
                          ? 'Sign in'
                          : 'Sign in again',
                    ),
                  ),
                if (account.status == AccountStatus.paused)
                  AsyncButton(
                    label: 'Resume',
                    kind: interrupted && !_oauth ? ButtonKind.outlined : ButtonKind.filled,
                    onPressed: () =>
                        _update(ref, const UpdateAccountRequest(status: UpdateAccountRequestStatus.connected)),
                  ),
                if (connected) ...[
                  // The first import goes on by itself, one part a day.
                  if (!(account.importProgress?.importing ?? false))
                    AsyncButton(
                      label: 'Import listings',
                      kind: ButtonKind.outlined,
                      onPressed: () => _queue(
                        context,
                        ref,
                        () => api.importNow(id: account.id),
                        'Import queued for ${account.label}.',
                      ),
                    ),
                  AsyncButton(
                    label: 'Check for sales',
                    kind: ButtonKind.outlined,
                    onPressed: () => _queue(
                      context,
                      ref,
                      () => api.checkSalesNow(id: account.id),
                      'Sales check queued for ${account.label}.',
                    ),
                  ),
                ],
              ],
            ),
            if (connected && marketplace?.executor == Executor.worker) _WorkerHint(account),
          ],
        ),
      ),
    );
  }
}

/// Browser marketplaces do nothing while their worker is off. Say so (admins see the worker
/// list; everyone else would get a 403).
class _WorkerHint extends ConsumerWidget {
  const _WorkerHint(this.account);
  final Account account;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (!(ref.watch(currentUserProvider)?.isAdmin ?? false)) return const SizedBox.shrink();
    final workers = ref.watch(workersProvider).value;
    if (workers == null) return const SizedBox.shrink();
    final able = workers.where((w) => w.revokedAt == null && (account.workerId == null || w.id == account.workerId));
    if (able.any(workerOnline)) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: 12, right: 8),
      child: Text.rich(
        TextSpan(
          text: "The browser worker for this account isn't running, so sales go unnoticed. ",
          children: [
            WidgetSpan(
              alignment: PlaceholderAlignment.middle,
              child: TextButton(onPressed: () => context.go('/workers'), child: const Text('See workers')),
            ),
          ],
        ),
        style: context.text.bodySmall,
      ),
    );
  }
}

class _AccountSettingsDialog extends ConsumerStatefulWidget {
  const _AccountSettingsDialog({required this.account, required this.marketplace});
  final Account account;
  final Marketplace? marketplace;

  @override
  ConsumerState<_AccountSettingsDialog> createState() => _AccountSettingsDialogState();
}

class _AccountSettingsDialogState extends ConsumerState<_AccountSettingsDialog> {
  late final _label = TextEditingController(text: widget.account.label);
  late int _sales = _setting('salesPollMinutes') ?? widget.marketplace?.salesPollMinutes.toInt() ?? 10;
  late int _import = _setting('importPollMinutes') ?? widget.marketplace?.importPollMinutes.toInt() ?? 360;

  late int _perDay = _setting('listingsPerDay') ?? 500;
  late bool _quiet =
      !widget.account.settings.containsKey('quietHours') || widget.account.settings['quietHours'] != null;

  late final bool _wasQuiet = _quiet;

  String get _quietHours {
    final set = widget.account.settings['quietHours'] as Map?;
    String clock(Object? hour) => DateFormat.j().format(DateTime(2000, 1, 1, hour! as int));
    return 'No visits from ${clock(set?['from'] ?? 23)} to ${clock(set?['to'] ?? 7)}, except when you ask';
  }

  int? _setting(String key) => (widget.account.settings[key] as num?)?.toInt();

  @override
  void dispose() {
    _label.dispose();
    super.dispose();
  }

  static String _every(int minutes) => minutes == 0
      ? 'Only when I ask'
      : minutes % 1440 == 0
      ? 'Every ${minutes == 1440 ? 'day' : '${minutes ~/ 1440} days'}'
      : minutes % 60 == 0
      ? 'Every ${minutes == 60 ? 'hour' : '${minutes ~/ 60} hours'}'
      : 'Every $minutes minutes';

  Widget _interval(
    String label,
    int value,
    List<int> options,
    void Function(int) onChanged, [
    String Function(int) describe = _every,
  ]) => DropdownButtonFormField<int>(
    initialValue: value,
    decoration: InputDecoration(labelText: label),
    items: [
      for (final m in ({...options, value}.toList()..sort())) DropdownMenuItem(value: m, child: Text(describe(m))),
    ],
    onChanged: (v) => setState(() => onChanged(v!)),
  );

  @override
  Widget build(BuildContext context) {
    // Checking a website too often looks like a bot; only offer API marketplaces short gaps.
    final api = widget.marketplace?.executor != Executor.worker;
    return FormDialog<void>(
      title: 'Name and schedule',
      submitLabel: 'Save',
      onSubmit: () async {
        await ref
            .read(apiProvider)
            .accounts
            .updateAccount(
              id: widget.account.id,
              body: UpdateAccountRequest(
                label: _label.text.trim(),
                settings: UpdateAccountRequestSettings(
                  salesPollMinutes: _sales,
                  importPollMinutes: _import,
                  listingsPerDay: api ? null : _perDay,
                  // Only when switched: someone may have set other hours through the API.
                  quietHours: api || _quiet == _wasQuiet
                      ? null
                      : (value: _quiet ? const UpdateAccountRequestSettingsQuietHours(from: 23, to: 7) : null),
                ),
              ),
            );
        ref.invalidate(accountsProvider);
      },
      children: [
        Field(_label, 'Name', required: true),
        _interval('Check for sales', _sales, api ? [5, 10, 30, 60] : [120, 240, 480, 1440], (v) => _sales = v),
        _interval('Import new listings', _import, [0, 360, 720, 1440, 10080], (v) => _import = v),
        if (!api) ...[
          if (widget.account.importProgress?.importing ?? false)
            _interval(
              'First import',
              _perDay,
              [250, 500, 1000],
              (v) => _perDay = v,
              (n) => 'Up to $n more listings a day',
            ),
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            title: const Text('Pause overnight'),
            subtitle: Text(_quietHours),
            value: _quiet,
            onChanged: (v) => setState(() => _quiet = v),
          ),
        ],
      ],
    );
  }
}

class _ImportsDialog extends ConsumerWidget {
  const _ImportsDialog(this.account);
  final Account account;

  @override
  Widget build(BuildContext context, WidgetRef ref) => AlertDialog(
    title: Text('Imports from ${account.label}'),
    content: SizedBox(
      width: 460,
      height: 380,
      child: AsyncView(
        value: ref.watch(importsProvider(account.id)),
        onRetry: () => ref.invalidate(importsProvider(account.id)),
        builder: (runs) => runs.isEmpty
            ? const Center(child: Text('No imports yet.'))
            : ListView.separated(
                itemCount: runs.length,
                separatorBuilder: (_, _) => const Divider(),
                itemBuilder: (_, i) {
                  final s = runs[i].stats;
                  int n(String key) => (s[key] ?? 0).toInt();
                  final parts = [
                    plural(n('seen'), 'listing'),
                    if (n('createdItems') > 0) '${n('createdItems')} new',
                    if (n('linkedBySku') > 0) '${n('linkedBySku')} linked by SKU',
                    if (n('needsReview') > 0) '${n('needsReview')} to review',
                    if (n('ended') > 0) '${n('ended')} ended',
                    if (n('sold') > 0) '${n('sold')} sold',
                    if (!runs[i].complete) 'incomplete',
                  ];
                  return ListTile(
                    contentPadding: EdgeInsets.zero,
                    title: Text(dateTime(runs[i].createdAt)),
                    subtitle: Text(parts.join(', ')),
                  );
                },
              ),
      ),
    ),
    actions: [TextButton(onPressed: () => Navigator.pop(context), child: const Text('Close'))],
  );
}
