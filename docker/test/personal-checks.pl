use strict;
use warnings;
use Test::More;
use JSON::PP;
require './docker/personal.pl';

my $m=decode_json(read_file(shift));
my $id=$m->{services}{api}{environment}{CAPYBARA_DEPLOYMENT__ID};
check_model($m,$id);
for my $change (
 sub {delete $_[0]{services}{'store-api-control'}},
 sub {$_[0]{services}{'store-worker-standard'}{command}[0]='foreign'},
 sub {$_[0]{services}{'store-gateway-control'}{volumes}[0]{read_only}=0},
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
done_testing();
