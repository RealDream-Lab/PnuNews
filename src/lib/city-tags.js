// The city tags of a news: the cities among its targets plus the city that published it (when the publisher is a city).
// They are rebuilt on every save from what is stored, so a changed target list or a handed-over news never keeps a stale tag.
// A news with no city anywhere (national or provincial only) simply has no city tag.
// `connection` is the transaction connection of the save, so the tags commit or roll back together with the news.
export async function syncCityTags(connection, newsId) {
  await connection.execute('DELETE FROM news_city_tags WHERE news_id = ?', [newsId]);
  await connection.execute(
    `INSERT INTO news_city_tags (news_id, region_id)
     SELECT CAST(? AS UNSIGNED), city.id FROM regions city
     WHERE city.type = 'city' AND (
       city.id IN (SELECT target.region_id FROM news_targets target WHERE target.news_id = ?)
       OR city.id = (SELECT origin.origin_region_id FROM news origin WHERE origin.id = ?)
     )`,
    [newsId, newsId, newsId],
  );
}
