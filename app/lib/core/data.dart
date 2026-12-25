import 'dart:math';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/misc.dart' show ProviderOrFamily;

import 'api.dart';
import 'format.dart';

/// The most the server sends at once.
const _maxPage = 500;

final statsProvider = FutureProvider<Stats>((ref) => ref.watch(apiProvider).items.getStats());

final itemProvider = FutureProvider.autoDispose.family<ItemDetail, String>(
  (ref, id) => ref.watch(apiProvider).items.getItem(id: id),
);

final tagsProvider = FutureProvider.autoDispose<List<Tag>>((ref) => ref.watch(apiProvider).tags.listTags());

typedef ReviewQueue = ({List<ReviewEntry> entries, bool complete});

/// The listings to review, loaded page by page.
class ReviewNotifier extends AsyncNotifier<ReviewQueue> {
  static const pageSize = 30;
  int _wanted = pageSize;
  bool _loadingMore = false;

  /// A refresh reloads everything already on screen, so nobody loses their place.
  @override
  Future<ReviewQueue> build() {
    ref.watch(apiProvider);
    return _load(const [], _wanted);
  }

  /// [entries] and the ones after them, until there are [count].
  Future<ReviewQueue> _load(List<ReviewEntry> entries, int count) async {
    final listings = ref.read(apiProvider).listings;
    var all = entries;
    while (all.length < count) {
      final limit = min(count - all.length, _maxPage);
      final next = await listings.listReviewQueue(offset: all.length, limit: limit);
      final seen = all.map((e) => e.id).toSet();
      final added = next.where((e) => !seen.contains(e.id)).toList();
      all = [...all, ...added];
      if (next.length < limit || added.isEmpty) return (entries: all, complete: true);
    }
    return (entries: all, complete: false);
  }

  Future<void> loadMore() async {
    final current = state.value;
    if (_loadingMore || state.isLoading || current == null || current.complete) return;
    _loadingMore = true;
    try {
      final next = await _load(current.entries, current.entries.length + pageSize);
      // Refreshed in the meantime: that is newer.
      if (!ref.mounted || !identical(state.value, current)) return;
      _wanted = max(pageSize, next.entries.length);
      state = AsyncData(next);
    } finally {
      _loadingMore = false;
    }
  }
}

final reviewProvider = AsyncNotifierProvider.autoDispose<ReviewNotifier, ReviewQueue>(ReviewNotifier.new);

final duplicatesProvider = FutureProvider.autoDispose<Duplicates>(
  (ref) => ref.watch(apiProvider).items.listDuplicates(),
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

final accountsProvider = FutureProvider<List<Account>>((ref) => ref.watch(apiProvider).accounts.listAccounts());

/// Why an account lists nothing for now. Null when it does.
String? holdReason(PostingHold hold) => switch (hold) {
  PostingHold.off => 'Listing is off in the settings',
  PostingHold.setup => 'Choose your policies and ZIP code in the settings first',
  PostingHold.check => 'Listing is on hold. Check your alerts first',
  PostingHold.firstImport => 'Starts after the first import',
  _ => null,
};

/// Why an item in line isn't up yet. Null when only its turn hasn't come.
String? waitReason(ItemMarketplace m) {
  final until = m.waitsUntil == null ? 'later' : 'after ${timeOrDay(m.waitsUntil!)}';
  return switch (m.waitsFor) {
    WaitReason.off => holdReason(PostingHold.off),
    WaitReason.setup => holdReason(PostingHold.setup),
    WaitReason.firstImport => holdReason(PostingHold.firstImport),
    WaitReason.check => holdReason(PostingHold.check),
    WaitReason.disconnected => 'Reconnect ${marketplaceName(m.marketplace)} first',
    WaitReason.worker => "The browser worker isn't running",
    WaitReason.photos => 'Its photos are still downloading',
    WaitReason.hours => 'Goes up $until',
    WaitReason.dailyLimit => 'Daily maximum reached. Goes up $until',
    WaitReason.retry => "Didn't work yet. Tries again $until",
    _ => null,
  };
}

final ebayPoliciesProvider = FutureProvider.autoDispose.family<EbayPolicies, String>(
  (ref, accountId) => ref.watch(apiProvider).ebay.listEbayPolicies(id: accountId),
);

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

/// What the AI features can do here, if an admin turned them on.
final aiFeaturesProvider = FutureProvider.autoDispose<AiFeatures>((ref) => ref.watch(apiProvider).ai.getAiFeatures());

final aiSettingsProvider = FutureProvider.autoDispose<AiSettings?>(
  (ref) async => (await ref.watch(apiProvider).ai.getAiSettings()).settings,
);

final skuSettingsProvider = FutureProvider.autoDispose<SkuSettings>(
  (ref) => ref.watch(apiProvider).items.getSkuSettings(),
);

/// The filters behind the Filters button. Days count from when an item was first listed.
typedef ItemFilters = ({
  int? minPriceCents,
  int? maxPriceCents,
  String? marketplace,
  int? minDays,
  int? maxDays,
  ItemMissing? missing,
});

const ItemFilters noFilters = (
  minPriceCents: null,
  maxPriceCents: null,
  marketplace: null,
  minDays: null,
  maxDays: null,
  missing: null,
);

typedef ItemsQuery = ({ItemStatus? status, String text, String? tag, ItemFilters filters, ItemSort? sort});

class ItemsQueryNotifier extends Notifier<ItemsQuery> {
  @override
  ItemsQuery build() => (status: ItemStatus.active, text: '', tag: null, filters: noFilters, sort: null);

  void _set({ItemStatus? status, String? text, String? tag, ItemFilters? filters, ItemSort? sort}) =>
      state = (status: status, text: text ?? state.text, tag: tag, filters: filters ?? state.filters, sort: sort);

  void setStatus(ItemStatus? status) => _set(status: status, tag: state.tag, sort: state.sort);
  void setText(String text) => _set(status: state.status, text: text, tag: state.tag, sort: state.sort);
  void setTag(String? tag) => _set(status: state.status, tag: tag, sort: state.sort);
  void setFilters(ItemFilters filters) =>
      _set(status: state.status, tag: state.tag, filters: filters, sort: state.sort);
  void setSort(ItemSort? sort) => _set(status: state.status, tag: state.tag, sort: sort);

  /// Everything with [tag], whatever its status.
  void showTag(String tag) => _set(text: '', tag: tag, filters: noFilters);

  /// What the AI made of a sentence, in place of whatever was set before.
  void apply(SmartSearchResult r) => state = (
    status: r.status,
    text: r.q ?? '',
    tag: r.tag,
    filters: (
      minPriceCents: r.minPriceCents,
      maxPriceCents: r.maxPriceCents,
      marketplace: r.marketplace,
      minDays: r.minDays,
      maxDays: r.maxDays,
      missing: r.missing,
    ),
    sort: r.sort,
  );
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
        minPriceCents: query.filters.minPriceCents,
        maxPriceCents: query.filters.maxPriceCents,
        marketplace: query.filters.marketplace,
        minDays: query.filters.minDays,
        maxDays: query.filters.maxDays,
        missing: query.filters.missing,
        sort: query.sort,
        offset: offset,
        limit: limit,
      );

  /// A refresh reloads everything already on screen, so scrolling back doesn't lose its place.
  @override
  Future<ItemPage> build() async {
    final wanted = max(_loaded, pageSize);
    var page = await _fetch(0, min(wanted, _maxPage));
    while (ref.mounted && page.items.length < min(wanted, page.total)) {
      final before = page.items.length;
      page = _join(page, await _fetch(before, min(wanted - before, _maxPage)));
      if (page.items.length == before) break;
    }
    return page;
  }

  static ItemPage _join(ItemPage page, ItemPage next) {
    final seen = page.items.map((i) => i.id).toSet();
    return ItemPage(
      items: [...page.items, ...next.items.where((i) => !seen.contains(i.id))],
      total: next.total,
      similar: next.similar,
    );
  }

  Future<void> loadMore() async {
    final current = state.value;
    if (_loadingMore || state.isLoading || current == null || current.items.length >= current.total) return;
    _loadingMore = true;
    try {
      final next = await _fetch(current.items.length, pageSize);
      // Refreshed in the meantime: that is newer.
      if (!ref.mounted || !identical(state.value, current)) return;
      final page = _join(current, next);
      _loaded = page.items.length;
      state = AsyncData(page);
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
    skuSettingsProvider,
    reviewProvider,
    duplicatesProvider,
    ignoredListingsProvider,
    alertsProvider,
  ]) {
    invalidate(p);
  }
}
