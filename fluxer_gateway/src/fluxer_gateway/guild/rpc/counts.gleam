// SPDX-License-Identifier: AGPL-3.0-or-later

import fluxer_gateway/core/channel
import fluxer_gateway/core/error.{type RpcError}
import fluxer_gateway/core/id.{type GuildId}
import fluxer_gateway/core/raw_json
import fluxer_gateway/guild/counts_cache
import fluxer_gateway/guild/read_model
import fluxer_gateway/guild/rpc/params.{type Params} as rpc_params
import gleam/json.{type Json}
import gleam/list
import gleam/result

pub fn handle(method: String, params: Params) -> Result(Json, RpcError) {
  case method {
    "guild.get_counts" -> {
      use guild <- result.try(rpc_params.guild(params))
      let #(member_count, presence_count) =
        counts_cache.counts(guild) |> result.unwrap(#(0, 0))
      let #(emoji_count, sticker_count, text_channel_count) =
        guild_storage_counts(guild)
      Ok(
        json.object([
          #("member_count", json.int(member_count)),
          #("presence_count", json.int(presence_count)),
          #("emoji_count", json.int(emoji_count)),
          #("sticker_count", json.int(sticker_count)),
          #("text_channel_count", json.int(text_channel_count)),
        ]),
      )
    }
    _ -> {
      use guilds <- result.try(rpc_params.guild_list(params, "guild_ids"))
      let unique = rpc_params.unique_sorted(guilds)
      use _ <- result.try(rpc_params.check_batch(list.length(unique)))
      Ok(
        json.object([
          #(
            "online_counts",
            json.array(counts_cache.bulk(unique), fn(row) {
              json.object([
                #("guild_id", id.json(row.0)),
                #("member_count", json.int(row.1)),
                #("online_count", json.int(row.2)),
              ])
            }),
          ),
        ]),
      )
    }
  }
}

fn guild_storage_counts(guild: GuildId) -> #(Int, Int, Int) {
  case read_model.get(guild) {
    Ok(view) -> {
      let emoji_count =
        raw_json.items(view.data.emojis)
        |> result.map(list.length)
        |> result.unwrap(0)
      let sticker_count =
        raw_json.items(view.data.stickers)
        |> result.map(list.length)
        |> result.unwrap(0)
      let text_channel_count =
        list.count(view.data.channels, fn(item) {
          case channel.kind(item) {
            channel.Text | channel.Announcement -> True
            _ -> False
          }
        })
      #(emoji_count, sticker_count, text_channel_count)
    }
    Error(Nil) -> #(0, 0, 0)
  }
}
