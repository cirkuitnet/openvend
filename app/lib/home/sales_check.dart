import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../theme.dart';

/// Is OpenVend looking for sales on this account? It has to be signed in, its worker running, and
/// the last look not too long ago.
bool isWatched(Account a) => a.status == AccountStatus.connected && a.workerOnline != false && !a.salesCheckLate;

/// Whether sales are noticed everywhere. The one thing that must never fail quietly.
class SalesCheck extends ConsumerWidget {
  const SalesCheck(this.accounts, {super.key});
  final List<Account> accounts;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final markets = ref.watch(marketsProvider);
    String names(Iterable<Account> some) =>
        {for (final a in some) markets.account(accounts, id: a.id, marketplace: a.marketplace, label: a.label)}
            .join(' · ');
    final off = accounts.where((a) => !isWatched(a)).toList();
    final fine = accounts.where(isWatched).toList();
    final ok = off.isEmpty;
    final last = off.length == 1 ? off.single.salesCheckedUntil : null;
    final about = [
      if (last != null) 'Last checked ${ago(last)}',
      if (fine.isNotEmpty) 'Still checking ${names(fine)}',
    ].join('. ');
    return Card(
      child: ListTile(
        minTileHeight: 68,
        leading: Icon(
          ok ? Icons.check_circle : Icons.error,
          color: ok ? context.stickers.live : context.stickers.sold,
          size: 28,
        ),
        title: Text(ok ? 'Watching for sales' : 'Not checking ${names(off)}', style: context.text.titleMedium),
        subtitle: ok
            ? Text(names(fine))
            : about.isEmpty
            ? null
            : Text(about),
        trailing: ok
            ? const Icon(Icons.chevron_right)
            : FilledButton(onPressed: () => context.go('/marketplaces'), child: const Text('Fix')),
        onTap: () => context.go('/marketplaces'),
      ),
    );
  }
}

/// In its place when the server doesn't answer: what is on the screen may be old.
class NoAnswer extends StatelessWidget {
  const NoAnswer({super.key, required this.onRetry});
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) => Card(
    child: ListTile(
      minTileHeight: 68,
      leading: Icon(Icons.cloud_off, color: context.stickers.sold, size: 28),
      title: Text("Can't reach OpenVend", style: context.text.titleMedium),
      subtitle: const Text('What you see may be out of date'),
      trailing: OutlinedButton(onPressed: onRetry, child: const Text('Try again')),
    ),
  );
}
