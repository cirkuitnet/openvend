import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../widgets/dialogs.dart';
import '../widgets/states.dart';
import 'selection.dart';

/// Takes the selected items down, after saying once what that does.
Future<void> takeDown(BuildContext context) => attempt(context, () async {
  final container = ProviderScope.containerOf(context);
  final selection = container.read(selectionProvider);
  if (selection == null) return;
  final body = selection.toRequest();
  final summary = await container.read(apiProvider).bulk.summarizeItems(body: SummarizeItemsRequest(selection: body));
  if (!context.mounted) return;

  final markets = container.read(marketsProvider);
  int sum(int Function(SelectionAccount a) of) => summary.accounts.fold(0, (n, a) => n + of(a));
  final listings = sum((a) => a.toTakeDown);
  final inLine = sum((a) => a.inLine);
  final staying = [
    for (final a in summary.accounts)
      if (a.staysUp > 0)
        '${count(a.staysUp)} on ${markets.name(a.marketplace)} ${a.staysUp == 1 ? 'stays' : 'stay'} up. '
            'Take ${a.staysUp == 1 ? 'it' : 'them'} down there.',
  ];
  if (listings == 0 && inLine == 0) {
    showMessage(context, staying.isEmpty ? 'None of these are up.' : staying.join(' '));
    return;
  }
  final ok = await confirm(
    context,
    title: listings > 0
        ? 'Take down ${plural(listings, 'listing')}?'
        : 'Take ${plural(inLine, 'listing')} out of line?',
    message: [
      if (listings > 0) 'Buyers no longer see ${listings == 1 ? 'it' : 'them'}. The items stay here.',
      if (listings > 0 && inLine > 0) "${count(inLine)} still in line won't go up.",
      if (listings == 0) "${inLine == 1 ? "It isn't" : "They aren't"} up yet, and won't go up.",
      ...staying,
    ].join('\n\n'),
    action: listings > 0 ? 'Take down' : 'Take out',
    destructive: listings > 0,
  );
  if (!ok) return;
  final done = await container.read(apiProvider).bulk.takeItemsDown(body: TakeItemsDownRequest(selection: body));
  container.read(selectionProvider.notifier).clear();
  refreshInventory(container.invalidate);
  container.invalidate(accountsProvider);
  if (!context.mounted) return;
  showMessage(
    context,
    [
      if (done.listings > 0) 'Taking down ${plural(done.listings, 'listing')}.',
      if (done.calledOff > 0) '${count(done.calledOff)} taken out of line.',
      if (done.skipped > 0) '${count(done.skipped)} left up.',
    ].join(' '),
  );
});
