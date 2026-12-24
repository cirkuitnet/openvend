import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/misc.dart' show ProviderOrFamily;

import 'api.dart';

final statsProvider = FutureProvider<Stats>((ref) => ref.watch(apiProvider).items.getStats());

final itemProvider = FutureProvider.autoDispose.family<ItemDetail, String>(
  (ref, id) => ref.watch(apiProvider).items.getItem(id: id),
);

final tagsProvider = FutureProvider.autoDispose<List<Tag>>((ref) => ref.watch(apiProvider).tags.listTags());

final reviewProvider = FutureProvider.autoDispose<List<ReviewEntry>>(
  (ref) => ref.watch(apiProvider).listings.listReviewQueue(),
);

final ignoredListingsProvider = FutureProvider.autoDispose<List<Listing>>(
  (ref) async =>
      (await ref.watch(apiProvider).listings.listListings(linkState: LinkState.ignored, limit: 500)).listings,
);

final alertsProvider = FutureProvider.autoDispose.family<List<Alert>, bool>(
  (ref, includeResolved) => ref.watch(apiProvider).alerts.listAlerts(includeResolved: '$includeResolved'),
);

final marketplacesProvider = FutureProvider<List<Marketplace>>(
  (ref) => ref.watch(apiProvider).accounts.listMarketplaces(),
);

/// Whether OpenVend can put new listings up there itself.
bool canPost(Marketplace? m) => m?.jobTypes.contains('post_listing') ?? false;

final accountsProvider = FutureProvider<List<Account>>((ref) => ref.watch(apiProvider).accounts.listAccounts());

final importsProvider = FutureProvider.autoDispose.family<List<ImportRun>, String>(
  (ref, accountId) => ref.watch(apiProvider).accounts.listImports(id: accountId),
);

final jobsProvider = FutureProvider.autoDispose.family<List<Job>, JobStatus?>(
  (ref, status) => ref.watch(apiProvider).jobs.listJobs(status: status, limit: 100),
);

final workersProvider = FutureProvider.autoDispose<List<Worker>>((ref) => ref.watch(apiProvider).workers.listWorkers());

/// Workers check in at least every 25 seconds, so a running one is never quiet for minutes.
bool workerOnline(Worker w) =>
    w.lastSeenAt != null && DateTime.now().difference(w.lastSeenAt!) < const Duration(minutes: 3);

final usersProvider = FutureProvider.autoDispose<List<User>>((ref) => ref.watch(apiProvider).auth.listUsers());

final loginSettingsProvider = FutureProvider.autoDispose<LoginProviderSettings>(
  (ref) => ref.watch(apiProvider).auth.getLoginProvider(),
);

typedef ItemsQuery = ({ItemStatus? status, String text, String? tag});

class ItemsQueryNotifier extends Notifier<ItemsQuery> {
  @override
  ItemsQuery build() => (status: ItemStatus.active, text: '', tag: null);
  void setStatus(ItemStatus? status) => state = (status: status, text: state.text, tag: state.tag);
  void setText(String text) => state = (status: state.status, text: text, tag: state.tag);
  void setTag(String? tag) => state = (status: state.status, text: state.text, tag: tag);

  /// Everything with [tag], whatever its status.
  void showTag(String tag) => state = (status: null, text: '', tag: tag);
}

final itemsQueryProvider = NotifierProvider<ItemsQueryNotifier, ItemsQuery>(ItemsQueryNotifier.new);

/// The items for one search, loaded page by page.
class ItemsNotifier extends AsyncNotifier<ItemPage> {
  ItemsNotifier(this.query);
  final ItemsQuery query;

  static const pageSize = 60;
  int _loaded = pageSize;
  bool _loadingMore = false;

  Future<ItemPage> _fetch(int offset, int limit) => ref
      .read(apiProvider)
      .items
      .listItems(
        status: query.status,
        q: query.text.isEmpty ? null : query.text,
        tag: query.tag,
        offset: offset,
        limit: limit,
      );

  /// A refresh reloads everything already on screen, so scrolling back doesn't lose its place.
  @override
  Future<ItemPage> build() => _fetch(0, _loaded.clamp(pageSize, 500));

  Future<void> loadMore() async {
    final current = state.value;
    if (_loadingMore || state.isLoading || current == null || current.items.length >= current.total) return;
    _loadingMore = true;
    try {
      final next = await _fetch(current.items.length, pageSize);
      if (!ref.mounted) return;
      final seen = current.items.map((i) => i.id).toSet();
      final items = [...current.items, ...next.items.where((i) => !seen.contains(i.id))];
      _loaded = items.length;
      state = AsyncData(ItemPage(items: items, total: next.total));
    } finally {
      _loadingMore = false;
    }
  }
}

final itemsProvider = AsyncNotifierProvider.autoDispose.family<ItemsNotifier, ItemPage, ItemsQuery>(ItemsNotifier.new);

/// After anything that changes items, listings or alerts. They affect each other (a sale ends
/// listings, a link clears a review), so refresh them together.
void refreshInventory(void Function(ProviderOrFamily) invalidate) {
  for (final p in <ProviderOrFamily>[
    statsProvider,
    itemsProvider,
    itemProvider,
    tagsProvider,
    reviewProvider,
    ignoredListingsProvider,
    alertsProvider,
  ]) {
    invalidate(p);
  }
}
