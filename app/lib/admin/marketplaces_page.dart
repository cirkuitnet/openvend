import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../core/session.dart';
import '../marketplaces/special.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/dialogs.dart';
import '../widgets/info_tip.dart';
import '../widgets/market_logo.dart';
import '../widgets/page.dart';
import '../widgets/poll.dart';
import '../widgets/states.dart';
import '../widgets/stickers.dart';
import 'browser_connect.dart';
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
            builder: (list) =>
                RowsCard(children: [for (final m in list) m.serverSetup == null ? _AddRow(m) : _NeedsSetup(m)]),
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
      leading: MarketLogo(marketplace.id),
      title: TipTitle(
        marketplace.displayName,
        oauth
            ? 'You sign in on ${marketplace.displayName}; OpenVend never sees the password.'
            : 'You sign in here, in a browser that runs next to your server. OpenVend never keeps the password.',
      ),
      trailing: OutlinedButton(
        onPressed: () => oauth
            ? specialMarketplaces[marketplace.id]?.connect?.call(context, ref)
            : showBrowserConnect(context, ref, marketplace),
        child: const Text('Connect'),
      ),
    );
  }
}

/// A marketplace that needs something on the server first.
class _NeedsSetup extends StatelessWidget {
  const _NeedsSetup(this.marketplace);
  final Marketplace marketplace;

  @override
  Widget build(BuildContext context) => ListTile(
    minTileHeight: 72,
    leading: MarketLogo(marketplace.id),
    title: Text(marketplace.displayName),
    subtitle: Text(marketplace.serverSetup!),
    trailing: marketplace.serverSetupUrl == null
        ? null
        : OutlinedButton(
            onPressed: () => launchUrl(Uri.parse(marketplace.serverSetupUrl!)),
            child: const Text('Setup guide'),
          ),
  );
}

class _AccountCard extends ConsumerWidget {
  const _AccountCard({super.key, required this.account, required this.marketplace});
  final Account account;
  final Marketplace? marketplace;

  bool get _oauth => marketplace?.auth == MarketplaceAuth.oauth;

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
          'Nothing changes on ${ref.read(marketsProvider).name(account.marketplace)}. Your items and sales history stay.',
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

  String _waiting(Posting p) {
    final items = '${plural(p.waiting, 'item')} waiting to be listed here';
    final why = holdReason(p.hold, marketplace);
    return [
      if (p.waiting == 0 && p.hold == PostingHold.setup) 'Nothing can be listed here yet. $why',
      if (p.waiting > 0) why == null ? '$items, up to ${p.postsPerDay} a day' : '$items. $why',
      if (p.doneAt != null) 'Done ${dayFromNow(p.doneAt!)}',
      if (p.copying > 0) '${plural(p.copying, 'item')} waiting for a description and photos to be copied',
      if (p.incomplete > 0)
        '${plural(p.incomplete, 'item needs', 'items need')} a price, a photo, a description or a shorter title first',
      if (p.canList && p.listItems && p.autoList && p.fromOthers > 0)
        '${plural(p.fromOthers, 'item')} from other marketplaces not listed here. Add them in the settings',
    ].join('. ');
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final api = ref.read(apiProvider).accounts;
    final connected = account.status == AccountStatus.connected;
    final needsAuth = account.status == AccountStatus.needsAuth;
    final markets = ref.watch(marketsProvider);
    final name = markets.name(account.marketplace);
    final neverSignedIn = account.externalUserId == null;
    // A security check pauses the account with a reason. It is cleared in the same browser.
    final interrupted = account.status == AccountStatus.paused && account.statusReason != null;
    final (color, status) = switch (account.status) {
      AccountStatus.connected when account.workerOnline == false || account.salesCheckLate => (
        context.stickers.sold,
        'Not checking sales',
      ),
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
                MarketLogo(account.marketplace),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    spacing: 4,
                    children: [
                      Text(markets.fullAccount(account.marketplace, account.label), style: context.text.titleMedium),
                      StatusDot(color: color, label: status),
                    ],
                  ),
                ),
                MenuAnchor(
                  builder: (_, menu, _) => IconButton(
                    tooltip: 'Account options',
                    icon: const Icon(Icons.more_vert),
                    onPressed: () => menu.isOpen ? menu.close() : menu.open(),
                  ),
                  menuChildren: [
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
              padding: const EdgeInsets.only(top: 6, right: 8),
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
            if (_waiting(account.posting) case final waiting when waiting.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 12, right: 8),
                child: Text(waiting, style: context.text.bodyMedium),
              ),
            const SizedBox(height: 14),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                if (needsAuth || (interrupted && !_oauth))
                  FilledButton(
                    onPressed: () => _oauth
                        ? specialMarketplaces[account.marketplace]?.connect?.call(context, ref, account: account)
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
                  // The first import goes on by itself. If it stopped, there is no need to wait for that.
                  if (account.importProgress case final p when p == null || !p.importing || p.canImport)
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
                OutlinedButton(
                  onPressed: () => context.go('/marketplaces/${account.id}'),
                  child: const Text('Settings'),
                ),
              ],
            ),
            if (connected && account.workerOnline == false) const _WorkerHint(),
          ],
        ),
      ),
    );
  }
}

/// Browser marketplaces do nothing while their worker is off. Only admins can start one.
class _WorkerHint extends ConsumerWidget {
  const _WorkerHint();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final isAdmin = ref.watch(currentUserProvider)?.isAdmin ?? false;
    return Padding(
      padding: const EdgeInsets.only(top: 12, right: 8),
      child: Text.rich(
        TextSpan(
          text: "The browser worker isn't running, so sales here go unnoticed. ",
          children: [
            if (isAdmin)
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
