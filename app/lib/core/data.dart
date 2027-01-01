import 'dart:math';

import 'package:dio/dio.dart' show Options;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/misc.dart' show ProviderOrFamily;

import 'api.dart';
import 'format.dart';
import 'item_window.dart';
import 'marketplaces.dart';
import 'paged.dart';

export 'item_window.dart';

final statsProvider = FutureProvider<Stats>((ref) => ref.watch(apiProvider).items.getStats());

final itemProvider = FutureProvider.autoDispose.family<ItemDetail, String>(
  (ref, id) => ref.watch(apiProvider).items.getItem(id: id),
);

final tagsProvider = FutureProvider.autoDispose<List<Tag>>((ref) => ref.watch(apiProvider).tags.listTags());

/// What may be the same, loaded page by page.
class MatchesNotifier extends AsyncNotifier<Matches> {
  static const pageSize = 30;
  int _wanted = pageSize;
  bool _loadingMore = false;

  /// A refresh reloads everything already on screen, so nobody loses their place.
  @override
  Future<Matches> build() {
    ref.watch(apiProvider);
    return _load(const [], _wanted);
  }

  /// [before] and the ones after them, until there are [count].
  Future<Matches> _load(List<Match> before, int count) async {
    final client = ref.read(apiProvider).matches;
    var all = before;
    while (true) {
      final next = await client.listMatches(offset: all.length, limit: min(count - all.length, maxPage));
      final seen = all.map((m) => m.id).toSet();
      final added = next.matches.where((m) => !seen.contains(m.id)).toList();
      all = [...all, ...added];
      // Nothing new: the order changed meanwhile. The rest comes with the next refresh.
      if (all.length >= min(count, next.total) || added.isEmpty) {
        return Matches(matches: all, total: added.isEmpty ? all.length : next.total);
      }
    }
  }

  Future<void> loadMore() async {
    final current = state.value;
    if (_loadingMore || state.isLoading || current == null || current.complete) return;
    _loadingMore = true;
    try {
      final next = await _load(current.matches, current.matches.length + pageSize);
      // Refreshed in the meantime: that is newer.
      if (!ref.mounted || !identical(state.value, current)) return;
      _wanted = max(pageSize, next.matches.length);
      state = AsyncData(next);
    } finally {
      _loadingMore = false;
    }
  }
}

extension MatchesX on Matches {
  bool get complete => matches.length >= total;
}

extension MatchX on Match {
  /// The same while the question is: it changes when another item becomes the best guess.
  String get id => '${from.id} ${items.firstOrNull?.id}';
}

final matchesProvider = AsyncNotifierProvider.autoDispose<MatchesNotifier, Matches>(MatchesNotifier.new);

final ignoredListingsProvider = FutureProvider.autoDispose<List<Listing>>(
  (ref) async =>
      (await ref.watch(apiProvider).listings.listListings(linkState: LinkState.ignored, limit: 500)).listings,
);

final alertsProvider = FutureProvider.autoDispose.family<List<Alert>, bool>(
  (ref, includeResolved) => ref.watch(apiProvider).alerts.listAlerts(includeResolved: '$includeResolved'),
);

/// For the Alerts screen: all of them, page by page. The argument includes finished ones.
class AlertListNotifier extends RecentNotifier<Alert> {
  AlertListNotifier(this.includeResolved);
  final bool includeResolved;
  @override
  Future<List<Alert>> fetchRows(int offset, int limit) =>
      ref.read(apiProvider).alerts.listAlerts(includeResolved: '$includeResolved', offset: offset, limit: limit);
  @override
  String idOf(Alert row) => row.id;
}

final alertListProvider = AsyncNotifierProvider.autoDispose.family<AlertListNotifier, Recent<Alert>, bool>(
  AlertListNotifier.new,
);

final marketplacesProvider = FutureProvider<List<Marketplace>>(
  (ref) => ref.watch(apiProvider).marketplaces.listMarketplaces(),
);

final accountsProvider = FutureProvider<List<Account>>(
  // Home says from this that sales are being watched: no answer has to count as one.
  (ref) => ref.watch(apiProvider).accounts.listAccounts(options: Options(receiveTimeout: const Duration(seconds: 30))),
);

/// Why an account lists nothing for now. Null when it does.
String? holdReason(PostingHold hold, Marketplace? market) => switch (hold) {
  PostingHold.off => 'Listing is off in the settings',
  PostingHold.setup => market?.setupHint ?? 'Finish its settings first',
  PostingHold.check => 'Listing is on hold. Look under "To fix" first',
  PostingHold.firstImport => 'Starts after the first import',
  _ => null,
};

/// Why an item in line isn't up yet. Null when only its turn hasn't come.
String? waitReason(ItemMarketplace m, Markets markets) {
  String? held(PostingHold hold) => holdReason(hold, markets[m.marketplace]);
  final until = m.waitsUntil == null ? 'later' : 'after ${timeOrDay(m.waitsUntil!)}';
  return switch (m.waitsFor) {
    WaitReason.off => held(PostingHold.off),
    WaitReason.setup => held(PostingHold.setup),
    WaitReason.firstImport => held(PostingHold.firstImport),
    WaitReason.check => held(PostingHold.check),
    WaitReason.disconnected => 'Reconnect ${markets.name(m.marketplace)} first',
    WaitReason.worker => "The browser worker isn't running",
    WaitReason.photos => 'Its photos are still downloading',
    WaitReason.hours => 'Goes up $until',
    WaitReason.retry => "Didn't work yet. Tries again $until",
    _ => null,
  };
}

final importsProvider = FutureProvider.autoDispose.family<List<ImportRun>, String>(
  (ref, accountId) => ref.watch(apiProvider).accounts.listImports(id: accountId),
);

class JobsNotifier extends RecentNotifier<Job> {
  JobsNotifier(this.status);
  final JobStatus? status;
  @override
  Future<List<Job>> fetchRows(int offset, int limit) =>
      ref.read(apiProvider).jobs.listJobs(status: status, offset: offset, limit: limit);
  @override
  String idOf(Job row) => row.id;
}

final jobsProvider = AsyncNotifierProvider.autoDispose.family<JobsNotifier, Recent<Job>, JobStatus?>(JobsNotifier.new);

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
  bool pending,
  bool renewable,
});

const ItemFilters noFilters = (
  minPriceCents: null,
  maxPriceCents: null,
  marketplace: null,
  minDays: null,
  maxDays: null,
  missing: null,
  pending: false,
  renewable: false,
);

/// Only what can be renewed now.
const ItemFilters toRenew = (
  minPriceCents: null,
  maxPriceCents: null,
  marketplace: null,
  minDays: null,
  maxDays: null,
  missing: null,
  pending: false,
  renewable: true,
);

/// What the items page shows. With [toFix], only what needs a hand before it can go up.
typedef ItemsQuery = ({ItemStatus? status, bool toFix, String text, String? tag, ItemFilters filters, ItemSort? sort});

extension ItemsQueryX on ItemsQuery {
  ItemQuery toRequest() => ItemQuery(
    status: status,
    q: text.isEmpty ? null : text,
    tag: tag,
    minPriceCents: filters.minPriceCents,
    maxPriceCents: filters.maxPriceCents,
    marketplace: filters.marketplace,
    minDays: filters.minDays,
    maxDays: filters.maxDays,
    missing: filters.missing,
    pending: filters.pending ? 'true' : null,
    renewable: filters.renewable ? 'true' : null,
  );
}

/// Home's search button opens the items with the cursor in the search.
class StartSearch extends Notifier<bool> {
  @override
  bool build() => false;
  void ask() {
    ref.read(itemsQueryProvider.notifier).startAll();
    state = true;
  }

  bool take() {
    final asked = state;
    if (asked) Future(() => state = false);
    return asked;
  }
}

final startSearchProvider = NotifierProvider<StartSearch, bool>(StartSearch.new);

extension NarrowedX on ItemsQuery {
  /// Does the Filters button leave something out, or change the order?
  bool get narrowed => filters != noFilters || tag != null || sort != null;
}

class ItemsQueryNotifier extends Notifier<ItemsQuery> {
  @override
  ItemsQuery build() => (status: ItemStatus.active, toFix: false, text: '', tag: null, filters: noFilters, sort: null);

  void _set({ItemStatus? status, bool? toFix, String? text, String? tag, ItemFilters? filters, ItemSort? sort}) =>
      state = (
        status: status,
        toFix: toFix ?? state.toFix,
        text: text ?? state.text,
        tag: tag,
        filters: filters ?? state.filters,
        sort: sort,
      );

  void setStatus(ItemStatus? status) => _set(status: status, toFix: false, tag: state.tag, sort: state.sort);

  /// From Home: all of them, whatever was searched for before.
  void startToFix() => state = _clean(toFix: true);
  void startAll() => state = _clean();
  void startSold() => state = _clean(status: ItemStatus.sold);
  void startToRenew() => state = _clean(status: ItemStatus.active, filters: toRenew);
  ItemsQuery _clean({ItemStatus? status, bool toFix = false, ItemFilters filters = noFilters}) =>
      (status: status, toFix: toFix, text: '', tag: null, filters: filters, sort: null);
  void showToFix() => _set(toFix: true, tag: state.tag, sort: state.sort);
  void setText(String text) => _set(status: state.status, text: text, tag: state.tag, sort: state.sort);
  void setTag(String? tag) => _set(status: state.status, tag: tag, sort: state.sort);
  void setFilters(ItemFilters filters) =>
      _set(status: state.status, tag: state.tag, filters: filters, sort: state.sort);

  /// Everything behind the Filters button at once.
  void narrow({required ItemFilters filters, required String? tag, required ItemSort? sort}) =>
      _set(status: state.status, tag: tag, filters: filters, sort: sort);
  void setSort(ItemSort? sort) => _set(status: state.status, tag: state.tag, sort: sort);

  /// Everything with [tag], whatever its status.
  void showTag(String tag) => _set(toFix: false, text: '', tag: tag, filters: noFilters);

  /// What the AI made of a sentence, in place of whatever was set before.
  void apply(SmartSearchResult r) => state = (
    status: r.status,
    toFix: false,
    text: r.q ?? '',
    tag: r.tag,
    filters: (
      minPriceCents: r.minPriceCents,
      maxPriceCents: r.maxPriceCents,
      marketplace: r.marketplace,
      minDays: r.minDays,
      maxDays: r.maxDays,
      missing: r.missing,
      pending: false,
      renewable: false,
    ),
    sort: r.sort,
  );
}

final itemsQueryProvider = NotifierProvider<ItemsQueryNotifier, ItemsQuery>(ItemsQueryNotifier.new);

/// The problem someone settles for many items at once. What the AI answered starts out ticked, what is
/// empty doesn't: [flipped] are the items where someone changed that.
typedef FixFocus = ({FixGroup? group, Set<String> flipped});

extension FixTicks on FixFocus {
  bool ticked(String itemId) => (group?.toCheck ?? false) != flipped.contains(itemId);
}

class FixFocusNotifier extends Notifier<FixFocus> {
  @override
  FixFocus build() => (group: null, flipped: const {});
  void show(FixGroup? group) => state = (group: group, flipped: const {});
  void tick(Iterable<String> itemIds, {required bool on}) {
    final ids = itemIds.toSet();
    final usual = state.group?.toCheck ?? false;
    state = (group: state.group, flipped: on == usual ? state.flipped.difference(ids) : state.flipped.union(ids));
  }

  void settled(Iterable<String> itemIds) =>
      state = (group: state.group, flipped: state.flipped.difference(itemIds.toSet()));
}

final fixFocusProvider = NotifierProvider.autoDispose<FixFocusNotifier, FixFocus>(FixFocusNotifier.new);

/// The items that can't go up until someone does something, loaded page by page.
class ToFixNotifier extends PagedNotifier<ToFixPage> {
  ToFixNotifier(this.query);
  final ItemsQuery query;

  @override
  Future<ToFixPage> fetch(int offset, int limit) {
    final q = query.toRequest();
    final group = ref.read(fixFocusProvider).group?.key;
    return ref
        .read(apiProvider)
        .toFix
        .listItemsToFix(
          q: q.q,
          tag: q.tag,
          minPriceCents: q.minPriceCents,
          maxPriceCents: q.maxPriceCents,
          marketplace: q.marketplace,
          minDays: q.minDays,
          maxDays: q.maxDays,
          missing: q.missing,
          pending: q.pending,
          renewable: q.renewable,
          sort: query.sort,
          offset: offset,
          limit: limit,
          group: group,
        );
  }

  @override
  int length(ToFixPage page) => page.items.length;
  @override
  int total(ToFixPage page) => page.total;
  @override
  ToFixPage join(ToFixPage page, ToFixPage next) {
    final seen = page.items.map((i) => i.id).toSet();
    return ToFixPage(
      items: [...page.items, ...next.items.where((i) => !seen.contains(i.id))],
      total: next.total,
      // What came first was seen first.
      shownAt: page.shownAt,
      failed: next.failed,
    );
  }
}

final toFixProvider = AsyncNotifierProvider.autoDispose.family<ToFixNotifier, ToFixPage, ItemsQuery>(ToFixNotifier.new);

final fixGroupsProvider = FutureProvider.autoDispose.family<List<FixGroup>, ItemsQuery>((ref, query) {
  final q = query.toRequest();
  return ref
      .watch(apiProvider)
      .toFix
      .listFixGroups(
        q: q.q,
        tag: q.tag,
        minPriceCents: q.minPriceCents,
        maxPriceCents: q.maxPriceCents,
        marketplace: q.marketplace,
        minDays: q.minDays,
        maxDays: q.maxDays,
        missing: q.missing,
        pending: q.pending,
        renewable: q.renewable,
      );
});

/// What sold and isn't with its buyer yet.
final toHandOverProvider = FutureProvider.autoDispose<SalesToHandOver>(
  (ref) => ref.watch(apiProvider).sales.listSalesToHandOver(limit: ref.watch(toHandOverShownProvider)),
);

/// How many of them are loaded at most.
class ToHandOverShown extends Notifier<int> {
  static const _step = 25;
  static const _most = 500;
  @override
  int build() => _step;
  bool get canShowMore => state < _most;
  void more() => state = min(_most, state + _step);
}

final toHandOverShownProvider = NotifierProvider.autoDispose<ToHandOverShown, int>(ToHandOverShown.new);

/// New whenever [refreshInventory] ran, so that the lists aren't loaded a second time when the
/// counts that came with it turn out to have changed.
final refreshedProvider = Provider<Object>((_) => Object());

/// After anything that changes items, listings or alerts. They affect each other (a sale ends
/// listings, a link clears a review), so refresh them together.
void refreshInventory(void Function(ProviderOrFamily) invalidate) {
  for (final p in <ProviderOrFamily>[
    refreshedProvider,
    statsProvider,
    itemsProvider,
    toFixProvider,
    fixGroupsProvider,
    itemProvider,
    tagsProvider,
    skuSettingsProvider,
    matchesProvider,
    ignoredListingsProvider,
    alertsProvider,
    alertListProvider,
    toHandOverProvider,
  ]) {
    invalidate(p);
  }
}
