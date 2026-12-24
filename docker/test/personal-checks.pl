use strict;
use warnings;
use Test::More;
use JSON::PP;
use FindBin qw($Bin);
require './docker/personal.pl';

my $m=decode_json(read_file(shift));
my $id=$m->{services}{api}{environment}{CAPYBARA_DEPLOYMENT__ID};
check_model($m,$id);
for my $change (
 sub {delete $_[0]{services}{'store-api-control'}},
 sub {$_[0]{services}{'store-worker-standard'}{command}[0]='foreign'},
 sub {$_[0]{services}{'store-gateway-control'}{volumes}[0]{read_only}=0},
 sub {$_[0]{services}{'store-gateway-control'}{volumes}[0]{read_only}=1},
 sub {$_[0]{services}{'store-gateway-control'}{volumes}[0]{volume}{subpath}='other'},
 sub {$_[0]{services}{'store-api-standard'}{volumes}[0]{source}='pg-socket'},
 sub {my $v=$_[0]{services}{'store-api-standard'}{volumes}; push @$v,$v->[0]},
 sub {$_[0]{services}{'store-api-control'}{cap_add}=['SYS_ADMIN']},
 sub {$_[0]{services}{'store-api-control'}{ports}=[{}]},
 sub {$_[0]{services}{web}{ports}[0]{host_ip}='0.0.0.0'},
 sub {push @{$_[0]{services}{api}{volumes}}, {source=>'other',target=>'/unexpected'}},
 sub {$_[0]{services}{api}{image}=$_[0]{services}{worker}{image}},
){
 my $copy=decode_json(encode_json($m));
 $change->($copy);
 ok(!eval {check_model($copy,$id);1},'refuses inconsistent Compose');
}
my $fixture=decode_json(read_file(shift));
my $slot='store-api-control';
my ($c)=grep {$_->{Name} =~ /store-api-control/} values %{$fixture->{container}};
my $image=$fixture->{image}{$c->{Config}{Image}};
check_container($m,$slot,$c,$image);
{
 # A partial create can leave a container without its verified slot inventory.
 local *main::inspect=sub {
  die "Unexpected inspect" unless $_[0] eq 'image' && $_[1] eq $c->{Config}{Image};
  return [$image];
 };
 ok(eval {check_project($m,{$slot=>$c},{$slot=>'fixture'},{},0);1},'verified partial slot passes the pre-retirement check');
 eval {check_project($m,{$slot=>$c},{'store-worker-standard'=>'fixture'},{},0)};
 is($@,"personal: Missing services or inconsistent images, volumes or networks. Restore the matching project.\n",
     'partial slot requires its own verified inventory before retirement');
}
for my $change (
 sub {$_[0]{Config}{Cmd}[0]='other'},
 sub {$_[0]{Image}='wrong'},
 sub {$_[0]{HostConfig}{ReadonlyRootfs}=0},
 sub {$_[0]{HostConfig}{MemorySwap}=211812352},
 sub {$_[0]{HostConfig}{CapAdd}=['SYS_ADMIN']},
 sub {$_[0]{HostConfig}{PortBindings}={other=>[]}},
 sub {$_[0]{HostConfig}{NetworkMode}='bridge'},
 sub {$_[0]{Mounts}[0]{RW}=1},
 sub {push @{$_[0]{Mounts}}, {Destination=>'/other'}},
 sub {push @{$_[0]{Config}{Env}}, 'EXTRA=1'},
){
 my $copy=decode_json(encode_json($c));
 $change->($copy);
 ok(!eval {check_container($m,$slot,$copy,$image);1},'refuses unsafe inspected slot');
}
my $plugins='/var/lib/capybara/plugins';
for my $name (qw(api worker gateway init ipc-init)) {
 my ($kernel)=grep {$_->{Config}{Labels}{'com.docker.compose.service'} eq $name} values %{$fixture->{container}};
 my $base=$fixture->{image}{$kernel->{Config}{Image}};
 ok(eval {check_container($m,$name,$kernel,$base);1},"accepts $name with inherited plugin volume");
 next unless $name eq 'api';
 for my $change (
  sub {pop @{$_[0]{Mounts}}},
  sub {push @{$_[0]{Mounts}}, $_[0]{Mounts}[-1]},
  sub {delete $_[1]{Config}{Volumes}{$plugins}},
  sub {$_[1]{Config}{Volumes}{'/other'}={}; $_[0]{Mounts}[-1]{Destination}='/other'},
  sub {$_[0]{Mounts}[-1]{Name}='named'},
  sub {$_[0]{Mounts}[-1]{Driver}='other'},
  sub {$_[0]{Mounts}[-1]{RW}=0},
  sub {$_[0]{HostConfig}{Mounts}=[{Target=>$plugins}]},
  sub {$_[0]{HostConfig}{Binds}=["other:$plugins:rw"]},
 ) {
  my ($copy,$img)=@{decode_json(encode_json([$kernel,$base]))};
  $change->($copy,$img);
  ok(!eval {check_container($m,$name,$copy,$img);1},'rejects missing or substituted plugin volume');
 }
 my $other=decode_json(encode_json($c));
 push @{$other->{Mounts}},$kernel->{Mounts}[-1];
 local $image->{Config}{Volumes}={$plugins=>{}};
 ok(!eval {check_container($m,$slot,$other,$image);1},'slot cannot inherit kernel volume');
}
# rc.250 on Docker Desktop 29.10.2 / Compose 5.8.1 (arm64), created only.
# Expand the verified slot names and destinations from the sanitized projection.
# The plugin volume name is synthetic. No daemon paths or container IDs are needed.
my $mac=file_json("$Bin/personal-mac-mounts.json")->{services};
my @stores=map {("store-$_-control","store-$_-standard")} qw(api worker gateway);
is_deeply([sort keys %$mac],[sort (@stores,'ipc-init')],'seven captured mount records');
for my $name (@stores,'ipc-init') {
 my ($original)=grep {$_->{Config}{Labels}{'com.docker.compose.service'} eq $name}
     values %{$fixture->{container}};
 my $base=$fixture->{image}{$original->{Config}{Image}};
 my $row=decode_json(encode_json($original));
 $row->{Mounts}=$mac->{$name}{Mounts};
 delete $row->{HostConfig}{Mounts};
 $row->{HostConfig}{Binds}=$mac->{$name}{HostConfig}{Binds};
 my $validate=sub {check_container($m,$name,$_[0],$base,{}); 1};
 my $refusal="personal: Unexpected $name image, command, mounts or privileges. Restore the matching release.\n";
 if ($name eq 'ipc-init') {
  is(scalar @{$row->{HostConfig}{Binds}},6,'initializer has six explicit declarations');
  eval {$validate->($row)};
  is($@,$refusal,'writable initializer declarations remain out of scope');
  next;
 }

 my $source="capybara-personal_$name";
 my $bind="${source}:/ipc:ro";
 is_deeply($row->{HostConfig}{Binds},[$bind],"$name has exactly its own read-only declaration");
 ok(eval {$validate->($row)},"$name accepts its exact read-only named volume");

 my $other='capybara-personal_'.($name eq $stores[0] ? $stores[1] : $stores[0]);
 my $structured={Type=>'volume',Source=>$source,Target=>'/ipc',ReadOnly=>JSON::PP::true};
 for my $case (
  ['missing declaration',sub {delete $_[0]{HostConfig}{Binds}}],
  ['null declaration',sub {$_[0]{HostConfig}{Binds}=undef}],
  ['empty declaration',sub {$_[0]{HostConfig}{Binds}=[]}],
  ['non-array declaration',sub {$_[0]{HostConfig}{Binds}=$bind}],
  ['trailing newline',sub {$_[0]{HostConfig}{Binds}=["$bind\n"]}],
  ['structured only',sub {delete $_[0]{HostConfig}{Binds}; $_[0]{HostConfig}{Mounts}=[$structured]}],
  ['duplicate',sub {push @{$_[0]{HostConfig}{Binds}},$bind}],
  ['extra',sub {push @{$_[0]{HostConfig}{Binds}},"${other}:/extra:ro"}],
  ['wrong slot',sub {$_[0]{HostConfig}{Binds}=["${other}:/ipc:ro"]}],
  ['host path',sub {$_[0]{HostConfig}{Binds}=['/tmp/not-a-volume:/ipc:ro']}],
  ['wrong target',sub {$_[0]{HostConfig}{Binds}=["${source}:/other:ro"]}],
  ['writable',sub {$_[0]{HostConfig}{Binds}=["${source}:/ipc:rw"]}],
  ['implicit mode',sub {$_[0]{HostConfig}{Binds}=["${source}:/ipc"]}],
  ['unknown option',sub {$_[0]{HostConfig}{Binds}=["$bind,z"]}],
  ['mixed declarations',sub {$_[0]{HostConfig}{Mounts}=[$structured]}],
  ['conflicting declarations',sub {$_[0]{HostConfig}{Mounts}=[{%$structured,Source=>$other}]}],
  ['missing mount',sub {$_[0]{Mounts}=[]}],
  ['duplicate mount',sub {push @{$_[0]{Mounts}},$_[0]{Mounts}[0]}],
  ['wrong effective source',sub {$_[0]{Mounts}[0]{Name}=$other}],
  ['wrong effective driver',sub {$_[0]{Mounts}[0]{Driver}='other'}],
  ['effective host bind',sub {$_[0]{Mounts}[0]{Type}='bind'}],
  ['effective writable',sub {$_[0]{Mounts}[0]{RW}=JSON::PP::true}],
  ['missing RW',sub {delete $_[0]{Mounts}[0]{RW}}],
  ['numeric RW',sub {$_[0]{Mounts}[0]{RW}=0}],
  ['string RW',sub {$_[0]{Mounts}[0]{RW}='0'}],
  ['null RW',sub {$_[0]{Mounts}[0]{RW}=undef}],
  ['unexpected subpath',sub {$_[0]{Mounts}[0]{Subpath}='other'}],
  ['wrong destination',sub {$_[0]{Mounts}[0]{Destination}='/other'}],
  ['misleading source',sub {$_[0]{Mounts}[0]{Source}={}}],
  ['numeric source',sub {$_[0]{Mounts}[0]{Source}=1}],
  ['unknown propagation',sub {$_[0]{Mounts}[0]{Propagation}='shared'}],
  ['mode mismatch',sub {$_[0]{Mounts}[0]{Mode}='rw'}],
 ) {
  my ($label,$change)=@$case;
  my $bad=decode_json(encode_json($row));
  $change->($bad);
  eval {$validate->($bad)};
  is($@,$refusal,"$name rejects $label");
 }
}
done_testing();
