import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../core/data.dart';
import '../notifications/offer.dart';
import '../theme.dart';
import '../widgets/page.dart';
import '../widgets/poll.dart';
import '../widgets/states.dart';
import '../widgets/wordmark.dart';
import 'sales_check.dart';
import 'to_do.dart';
import 'to_hand_over.dart';

/// What needs someone today: is OpenVend watching, what is there to do, and what has to go out.
class HomePage extends ConsumerWidget {
  const HomePage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final accounts = ref.watch(accountsProvider);
    // A failed refresh keeps what was there. It mustn't keep saying that all is well.
    final lost = [
      accounts,
      ref.watch(statsProvider),
      ref.watch(alertsProvider(false)),
      ref.watch(toHandOverProvider),
    ].any((v) => v.hasError);
    void refresh() => ref
      ..invalidate(accountsProvider)
      ..invalidate(statsProvider)
      ..invalidate(alertsProvider)
      ..invalidate(toHandOverProvider);
    return Poll(
      // The counts come with the shell. This is whether the marketplaces are still being watched.
      every: const Duration(seconds: 30),
      onTick: lost
          ? refresh
          : () => ref
              ..invalidate(accountsProvider)
              ..invalidate(toHandOverProvider),
      child: AppPage(
        titleWidget: context.isWide ? null : const FittedBox(fit: BoxFit.scaleDown, child: Wordmark(size: 22)),
        title: 'Home',
        maxWidth: 680,
        actions: [
          IconButton(
            tooltip: 'Search items',
            icon: const Icon(Icons.search),
            onPressed: () {
              ref.read(startSearchProvider.notifier).ask();
              context.go('/items');
            },
          ),
        ],
        children: [
          AsyncView(
            value: accounts,
            onRetry: refresh,
            builder: (accounts) => Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (lost) NoAnswer(onRetry: refresh) else if (accounts.isNotEmpty) SalesCheck(accounts),
                if (!lost) const NotificationsOffer(),
                const SectionTitle('To do'),
                ToDo(connected: accounts.isNotEmpty, lost: lost),
                ToHandOver(connected: accounts.isNotEmpty, lost: lost),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
